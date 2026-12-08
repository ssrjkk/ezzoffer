import test, { before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { loginAs, logout, post, readJson, useInMemoryDb } from './helpers/route-session';

/**
 * Черновики откликов по тексту вакансии.
 *
 * Письмо строится без LLM и без токена hh — из пересечения требований вакансии
 * (employer-dictionary) с резюме. Отсюда две обязательные группы проверок: в
 * письмо попадают только НАЗВАННЫЕ совпадения (иначе это выдумка про человека),
 * и пробелы называется вслух (иначе письмо выглядит рассылкой). Роут не должен
 * трогать confirmed_sent_at: черновик — это не отправка.
 */

let db: ReturnType<typeof import('../src/lib/db').createDatabase>;
let draftForVacancy: typeof import('../src/lib/cover-letter').draftForVacancy;
let resetCatalogCache: () => void;

before(async () => {
  useInMemoryDb();
  db = (await import('../src/lib/db')).db;
  ({ draftForVacancy } = await import('../src/lib/cover-letter'));
  resetCatalogCache = (await import('../src/lib/vacancies')).resetCatalogCache;
});

beforeEach(() => {
  for (const table of [
    'apply_events',
    'apply_outbox',
    'sessions',
    'bookmarks',
    'resumes',
    'letters',
    'applications',
    'vacancies',
    'users',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
});

function makeUser(
  id = 1,
  over: { plan?: string; expires?: number | null; role?: 'user' | 'owner' } = {},
): void {
  db.prepare(
    `INSERT INTO users (id, email, password_hash, plan, plan_expires_at, role, created_at, email_verified)
     VALUES (?,?,'h',?,?,?,?,1)`,
  ).run(
    id,
    `drafts${id}@example.test`,
    over.plan ?? 'pro',
    over.expires ?? Date.now() + 86_400_000,
    over.role ?? 'user',
    Date.now(),
  );
}

function makeVacancy(slug: string, about = VACANCY_TEXT, title = 'Разработчик'): void {
  db.prepare(
    `INSERT INTO vacancies (slug, source, source_id, title, company, salary, salary_min, salary_max,
      level, format, city, posted, category, about, responsibilities, requirements, bonus,
      source_url, contact_email, contact_phone, published_at, fetched_at)
     VALUES (?, 'hh', ?, ?, 'Тест', '200000', 200000, 250000, 'Middle', 'Удалённо', 'Москва',
      'сегодня', 'Разработка', ?, '[]', '[]', '[]', NULL, NULL, NULL, ?, ?)`,
  ).run(slug, slug.replace('hh-', ''), title, about, Date.now(), Date.now());
  // Без сброса каталога роут 30 секунд не видит вакансию: кэш чинится только
  // через upsertMany, а здесь прямая вставка.
  resetCatalogCache();
}

function makeBookmark(
  slug: string,
  over: {
    message?: string;
    confirmed?: number | null;
    status?: 'unknown' | 'open' | 'applied' | 'archived';
  } = {},
): void {
  db.prepare(
    `INSERT INTO bookmarks (user_id, job_slug, created_at, message, confirmed_sent_at, source_status)
     VALUES (1, ?, ?, ?, ?, ?)`,
  ).run(slug, Date.now(), over.message ?? '', over.confirmed ?? null, over.status ?? 'open');
}

function makeResume(content = RESUME, title = 'Senior Fullstack разработчик'): number {
  const now = Date.now();
  const res = db
    .prepare(
      `INSERT INTO resumes (user_id, title, content, years_label, ai_improved, created_at, updated_at)
       VALUES (1, ?, ?, '', 0, ?, ?)`,
    )
    .run(title, content, now, now);
  return Number(res.lastInsertRowid);
}

const RESUME = [
  'Senior Fullstack разработчик',
  'TypeScript, React, Python, Docker, PostgreSQL.',
  'В amoCRM сделал 270 автотестов и сократил регресс с 4 часов до 30 минут.',
].join('\n');

const VACANCY_TEXT = [
  'Нужен разработчик в команду платформы данных.',
  'Стек: TypeScript, React, PostgreSQL, Kubernetes, Redis.',
  'Опыт с TypeScript и React обязателен.',
].join('\n');

function vacancy(about = VACANCY_TEXT, over: Record<string, unknown> = {}) {
  return {
    slug: 'hh-1',
    source: 'hh',
    source_id: '1',
    title: 'Разработчик платформы',
    company: 'Тест',
    salary: '200000',
    salary_min: 200000,
    salary_max: null,
    level: 'Middle',
    format: 'Удалённо',
    city: 'Москва',
    posted: 'сегодня',
    published_at: Date.now(),
    category: 'Разработка',
    about,
    responsibilities: [],
    requirements: [],
    bonus: [],
    source_url: null,
    contact_email: null,
    contact_phone: null,
    ...over,
  } as unknown as Parameters<typeof draftForVacancy>[0];
}

function resumeRow(content = RESUME) {
  return { id: 1, title: 'Senior Fullstack разработчик', content, hh_id: null };
}

/** Фраза «у меня есть: …» — в ней не должно быть навыков, которых в резюме нет. */
function claimedSkills(text: string): string {
  const start = text.indexOf('у меня есть:');
  assert.notEqual(start, -1, `в письме нет фразы про совпадения:\n${text}`);
  return text.slice(start).split('.')[0];
}

test('без текста вакансии черновик не выдумывается', () => {
  assert.deepEqual(draftForVacancy(vacancy('   '), resumeRow()), {
    ok: false,
    reason: 'no-vacancy-text',
  });
});

test('без резюме черновика нет', () => {
  assert.deepEqual(draftForVacancy(vacancy(), null), { ok: false, reason: 'no-resume' });
});

test('пустое пересечение — отказ, а не шаблонные слова', () => {
  const out = draftForVacancy(
    vacancy('Требуется Kubernetes, Terraform и Figma. Дизайн продукта и инфраструктура.'),
    resumeRow('Менеджер по продажам: работа с клиентами, звонки, встречи.'),
  );
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.reason, 'no-overlap');
});

test('письмо называет совпадения и честно называет пробелы', () => {
  const out = draftForVacancy(vacancy(), resumeRow());
  assert.equal(out.ok, true, JSON.stringify(out));
  if (!out.ok) return;
  const { text } = out.draft;

  for (const skill of out.draft.matched) {
    assert.ok(claimedSkills(text).includes(skill), `не назван ${skill}: ${text}`);
  }
  assert.ok(out.draft.matched.includes('TypeScript'), `TypeScript должен совпасть: ${out.draft.matched}`);
  assert.ok(out.draft.missing.length > 0, 'пробелов нет — а Kubernetes и Redis в резюме нет');
  assert.ok(text.includes(out.draft.missing[0]), `пробел не назван в письме: ${text}`);
  assert.match(text, /такого опыта в моих проектах нет/, 'письмо не признаёт пробелы');
  assert.ok(!text.includes('не подтверждены'), `рассогласование числа при одном пробеле: ${text}`);
  assert.match(text, /270 автотестов/, 'в письмо не попала строка резюме с цифрой');
  // Служебные подсказки resumeMatch человеку показывать нельзя.
  assert.ok(!text.includes('читает фильтр'), 'в письмо ушёл текст-подсказка');
  assert.ok(!text.includes('{'), 'в письме остались нерендеренные подстановки');
});

test('пробел не подаётся как совпадение', () => {
  const out = draftForVacancy(vacancy(), resumeRow());
  assert.equal(out.ok, true);
  if (!out.ok) return;
  const claim = claimedSkills(out.draft.text);
  for (const gap of out.draft.missing) {
    assert.ok(!claim.includes(gap), `пробел ${gap} подан как опыт: ${claim}`);
  }
});

test('короткий список совпадений не дозаполняется чужими навыками', () => {
  const out = draftForVacancy(
    vacancy('Нужен разработчик. Требуется TypeScript и Kubernetes, много мониторинга.'),
    resumeRow(),
  );
  assert.equal(out.ok, true, JSON.stringify(out));
  if (!out.ok) return;
  assert.deepEqual(out.draft.matched, ['TypeScript'], out.draft.matched.join(', '));
  const claim = claimedSkills(out.draft.text);
  assert.ok(!claim.includes('Kubernetes'), `Kubernetes подан как опыт: ${claim}`);
  assert.ok(out.draft.text.includes('Kubernetes'), 'пробел Kubernetes не назван вслух');
});

test('дубли словаря не попадают в письмо двумя строками', () => {
  const out = draftForVacancy(vacancy(), resumeRow());
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.ok(out.draft.matched.includes('PostgreSQL'), out.draft.matched.join(', '));
  assert.ok(
    !out.draft.matched.includes('SQL'),
    `PostgreSQL и SQL — один навык в двух строках: ${out.draft.matched.join(', ')}`,
  );
});

test('совпадений не больше четырёх, пробелов не больше двух', () => {
  const out = draftForVacancy(
    vacancy(
      'Нужны TypeScript, React, Next.js, Node.js, Docker, PostgreSQL, Kubernetes, Redis, Kafka, MCP.',
    ),
    resumeRow(),
  );
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.draft.matched.length, 4, out.draft.matched.join(', '));
  assert.equal(out.draft.missing.length, 2, out.draft.missing.join(', '));
});

test('Go, LLM, RAG и MCP распознаются словарём', () => {
  const out = draftForVacancy(
    vacancy('Сервис на Go и Python, слой LLM поверх RAG, интеграции по MCP.'),
    resumeRow('Go, Python, MCP, RAG. Собрано 66 инструментов в MCP-сервере с RAG.'),
  );
  assert.equal(out.ok, true, JSON.stringify(out));
  if (!out.ok) return;
  assert.ok(out.draft.matched.includes('Go'), `Go не заявлен при наличии в резюме: ${out.draft.matched}`);
  assert.ok(out.draft.matched.includes('RAG'), `RAG не заявлен: ${out.draft.matched}`);
  assert.ok(out.draft.matched.includes('MCP'), `MCP не заявлен: ${out.draft.matched}`);
  assert.ok(
    out.draft.matched.includes('LLM') || out.draft.missing.includes('LLM'),
    `LLM вообще не попал в разбор: ${JSON.stringify(out.draft)}`,
  );
});

/*
 * Одна и та же фраза во всех письмах человека — это рассылка. Строка результата
 * выбирается под конкретную вакансию, и выбрать её надо из сделанных дел, а не
 * из раздела «о себе», где тоже встречаются цифры.
 */
const TWO_RESULTS = [
  'Senior Backend. Английский B2, работаю удалённо.',
  'Пайплайны на Kafka и PostgreSQL: 240 сообщений в секунду, консистентность проверена.',
  'UI-тесты на Playwright: 170 сценариев, покрытие автотестами +30%.',
].join('\n');

/**
 * Строка результата отдельно от перечня совпадений.
 *
 * Без этого проверка бессмысленна: навык называется и в «у меня есть: …», поэтому
 * искать подстроку по всему письму — значит не отличить выбранный результат от
 * первого попавшегося.
 */
function achievementOf(text: string): string {
  return text.split('\n').find((l) => l.startsWith('Что уже сделано:')) ?? '';
}

test('строка результата выбирается под вакансию, а не берётся первая', () => {
  const data = draftForVacancy(
    vacancy('Нужен инженер данных: Kafka, PostgreSQL, стриминг событий, метрики.'),
    resumeRow(TWO_RESULTS),
  );
  const ui = draftForVacancy(
    vacancy('Нужен QA-инженер: Playwright, автотесты интерфейса, покрытие кода.'),
    resumeRow(TWO_RESULTS),
  );
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(ui.ok, true, JSON.stringify(ui));
  if (!data.ok || !ui.ok) return;

  const dataLine = achievementOf(data.draft.text);
  const uiLine = achievementOf(ui.draft.text);
  assert.ok(dataLine.includes('Kafka'), `под вакансию данных не попала строка про Kafka: ${dataLine}`);
  assert.ok(!dataLine.includes('Playwright'), `в письмо про данные ушла строка про UI: ${dataLine}`);
  assert.ok(uiLine.includes('Playwright'), `под вакансию QA не попала строка про Playwright: ${uiLine}`);
  assert.notEqual(dataLine, '', 'у вакансии данных нет строки результата');
  assert.notEqual(uiLine, '', 'у вакансии QA нет строки результата');
});

test('уровень языка не выдаётся за результат работы', () => {
  const out = draftForVacancy(
    vacancy('Нужен TypeScript-разработчик: типы, React, клиентские приложения.'),
    resumeRow('Senior Fullstack. TypeScript, React.\nАнглийский B2, работаю удалённо, открыт к релокации.'),
  );
  assert.equal(out.ok, true, JSON.stringify(out));
  if (!out.ok) return;
  assert.ok(!out.draft.text.includes('Что уже сделано'), `в письмо ушёл уровень языка:\n${out.draft.text}`);
  assert.ok(!out.draft.text.includes('B2'), 'B2 подан как достижение');
});

test('один пробел читается без рассогласования числа', () => {
  const out = draftForVacancy(
    vacancy('Нужен разработчик: TypeScript, React и Terraform для инфраструктуры.'),
    resumeRow('Senior Fullstack: TypeScript, React, Python, PostgreSQL.'),
  );
  assert.equal(out.ok, true, JSON.stringify(out));
  if (!out.ok) return;
  assert.deepEqual(out.draft.missing, ['Terraform'], out.draft.missing.join(', '));
  assert.match(out.draft.text, /Terraform — такого опыта в моих проектах нет/);
});

test('точка в названии вакансии не удваивается в кавычках', () => {
  const dotted = vacancy('Нужен инженер Kubernetes, Docker, CI/CD и мониторинга.', {
    title: 'DevOps Engineer (Kubernetes / Highload).',
  });
  const outDotted = draftForVacancy(dotted, resumeRow());
  assert.equal(outDotted.ok, true, JSON.stringify(outDotted));
  if (!outDotted.ok) return;
  assert.ok(outDotted.draft.text.includes('«DevOps Engineer (Kubernetes / Highload)»'), outDotted.draft.text);
  assert.ok(!outDotted.draft.text.includes('.»'), `двойная точка в кавычках: ${outDotted.draft.text}`);
});

test('навык из другого резюме не объявляется отсутствующим', () => {
  const need = vacancy('Нужен backend: Python, FastAPI и LLM-ассистент, RAG по базе знаний.');
  const main = resumeRow('Backend на Python, FastAPI, PostgreSQL. Сделал 140 эндпоинтов и 30 витрин.');
  const ml = { id: 2, title: 'ML-инженер (Python / LLM / RAG)', content: 'LLM, RAG, пайплайны данных: 18 конвейеров, оценочные выборки 4 тысячи.', hh_id: null };

  const alone = draftForVacancy(need, main);
  const pair = draftForVacancy(need, main, [main, ml]);
  assert.equal(alone.ok, true, JSON.stringify(alone));
  assert.equal(pair.ok, true, JSON.stringify(pair));
  if (!alone.ok || !pair.ok) return;

  assert.ok(alone.draft.missing.includes('LLM'), 'без второго резюме LLM должно быть пробелом');
  assert.ok(!pair.draft.missing.includes('LLM'), `LLM есть в другом резюме, но назван пробелом:\n${pair.draft.text}`);
  assert.ok(!pair.draft.text.includes('LLM — такого опыта'), `в письме заявлено отсутствие чужого факта:\n${pair.draft.text}`);
  /* Совпадения по-прежнему только из того резюме, под которое письмо. */
  assert.ok(!claimedSkills(pair.draft.text).includes('RAG'), `RAG подан как опыт этого резюме: ${pair.draft.text}`);
});

test('если навыка нет ни в одном резюме, пробел остаётся в письме', () => {
  const need = vacancy('Нужен backend: Python, FastAPI и LLM-ассистент, RAG по базе знаний.');
  const main = resumeRow('Backend на Python, FastAPI, PostgreSQL. Сделал 140 эндпоинтов и 30 витрин.');
  const other = { id: 2, title: 'Fullstack', content: 'TypeScript, React, Node.js: 60 экранов и 12 сервисов.', hh_id: null };

  const out = draftForVacancy(need, main, [other]);
  assert.equal(out.ok, true, JSON.stringify(out));
  if (!out.ok) return;
  assert.ok(out.draft.missing.includes('LLM'), `пробел пропал без причины: ${out.draft.missing.join(', ')}`);
  assert.match(out.draft.text, /LLM[^.]*такого опыта в моих проектах нет/);
});

test('GitHub в резюме закрывает требование Git', () => {
  const out = draftForVacancy(
    vacancy('Нужен разработчик: TypeScript, React, работа с Git, код-ревью и GitHub Actions.'),
    resumeRow('TypeScript, React. Портфолио: github.com/example, CI на GitHub Actions.'),
  );
  assert.equal(out.ok, true, JSON.stringify(out));
  if (!out.ok) return;
  assert.ok(
    !out.draft.missing.includes('Git'),
    `Git назван отсутствующим при GitHub Actions в резюме: ${out.draft.text}`,
  );
  assert.ok(!out.draft.text.includes('Git — такого опыта'), 'письмо отрицает опыт, который есть');
});

/* ─── роут ─── */

async function callDrafts(body: unknown): Promise<Response> {
  const route = await import('../src/app/api/bookmarks/drafts/route');
  return route.POST(post(body));
}

function draftState(slug: string): { message: string; confirmed_sent_at: number | null } {
  return db
    .prepare('SELECT message, confirmed_sent_at FROM bookmarks WHERE job_slug = ?')
    .get(slug) as { message: string; confirmed_sent_at: number | null };
}

test('без сессии роут отдаёт 401', async () => {
  logout();
  const route = await import('../src/app/api/bookmarks/drafts/route');
  const res = await route.POST(post({}));
  assert.equal(res.status, 401);
  loginAs();
});

test('истёкший тариф не получает черновиков', async () => {
  makeUser(1, { plan: 'none', expires: null, role: 'user' });
  loginAs({ id: 1, plan: 'none', plan_expires_at: null, role: 'user' });
  const res = await callDrafts({});
  assert.equal(res.status, 403);
  assert.match((await readJson<{ error?: string }>(res)).error ?? '', /активируйте/i);
});

test('без резюме роут объясняет причину, а не пишет пустоту', async () => {
  makeUser();
  loginAs({ id: 1 });
  const res = await callDrafts({});
  assert.equal(res.status, 400);
  assert.match((await readJson<{ error?: string }>(res)).error ?? '', /резюме/i);
});

test('создатель без тарифа проходит гейт и получает черновики', async () => {
  makeUser(1, { plan: 'none', expires: null, role: 'owner' });
  loginAs({ id: 1, plan: 'none', plan_expires_at: null, role: 'owner' });
  makeResume();
  makeVacancy('hh-1');
  makeBookmark('hh-1');

  const res = await callDrafts({ limit: 10 });
  const body = await readJson<{ generated?: number; skipped?: Record<string, number> }>(res);
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.generated, 1, JSON.stringify(body));
});

test('черновик пишется в закладку, отметка об отправке остаётся пустой', async () => {
  makeUser();
  loginAs({ id: 1 });
  makeResume();
  makeVacancy('hh-1');
  makeBookmark('hh-1');

  const res = await callDrafts({});
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const row = draftState('hh-1');
  assert.ok(row.message.includes('TypeScript'), row.message);
  assert.equal(row.confirmed_sent_at, null, 'черновик помечен отправленным');
});

test('чужой черновик не перезаписывается, а с overwrite — перезаписывается', async () => {
  makeUser();
  loginAs({ id: 1 });
  makeResume();
  makeVacancy('hh-1');
  makeVacancy('hh-2');
  makeBookmark('hh-1', { message: 'Мои слова про этот отклик' });
  makeBookmark('hh-2', { message: 'Мои слова про этот отклик' });

  const first = await readJson<{ generated?: number; skipped?: Record<string, number> }>(
    await callDrafts({}),
  );
  assert.equal(first.generated, 0, JSON.stringify(first));
  assert.equal(first.skipped?.['has-message'], 2, JSON.stringify(first.skipped));
  assert.equal(draftState('hh-1').message, 'Мои слова про этот отклик');

  const second = await readJson<{ generated?: number }>(await callDrafts({ overwrite: true }));
  assert.equal(second.generated, 2, JSON.stringify(second));
  assert.notEqual(draftState('hh-1').message, 'Мои слова про этот отклик');
});

test('отправленные и уже откликнутые закладки не трогаются', async () => {
  makeUser();
  loginAs({ id: 1 });
  makeResume();
  makeVacancy('hh-1');
  makeVacancy('hh-2');
  makeVacancy('hh-3');
  makeBookmark('hh-1', { confirmed: Date.now(), message: 'Отправленное письмо' });
  makeBookmark('hh-2', { status: 'applied' });
  makeBookmark('hh-3');

  const body = await readJson<{ generated?: number; skipped?: Record<string, number> }>(
    await callDrafts({}),
  );
  assert.equal(body.generated, 1, JSON.stringify(body));
  assert.equal(body.skipped?.['already-sent'], 1, JSON.stringify(body.skipped));
  assert.equal(body.skipped?.['applied-on-source'], 1, JSON.stringify(body.skipped));
  assert.equal(draftState('hh-1').message, 'Отправленное письмо');
});

test('вакансия вне каталога и пустой снимок уходят в skipped', async () => {
  makeUser();
  loginAs({ id: 1 });
  makeResume();
  makeBookmark('hh-missing');
  makeVacancy('hh-empty', 'Разработчик');
  makeBookmark('hh-empty');

  const res = await callDrafts({});
  const body = await readJson<{ generated?: number; skipped?: Record<string, number> }>(res);
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.generated, 0, JSON.stringify(body));
  assert.equal(body.skipped?.['not-in-catalog'], 1, JSON.stringify(body.skipped));
  assert.equal(body.skipped?.['no-vacancy-text'], 1, JSON.stringify(body.skipped));
});

test('limit ограничивает число черновиков, а не число просмотренных закладок', async () => {
  makeUser();
  loginAs({ id: 1 });
  makeResume();
  for (const slug of ['hh-1', 'hh-2', 'hh-3']) {
    makeVacancy(slug);
    makeBookmark(slug);
  }

  const body = await readJson<{ generated?: number; slugs?: string[] }>(await callDrafts({ limit: 2 }));
  assert.equal(body.generated, 2, JSON.stringify(body));
  assert.equal(body.slugs?.length, 2);
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS c FROM bookmarks WHERE message <> ''").get() as { c: number }).c,
    2,
    'лимит должен ограничивать записи, а не число просмотренных закладок',
  );
});

test('slugs выбирает конкретные закладки', async () => {
  makeUser();
  loginAs({ id: 1 });
  makeResume();
  makeVacancy('hh-1');
  makeVacancy('hh-2');
  makeBookmark('hh-1');
  makeBookmark('hh-2');

  const body = await readJson<{ generated?: number; slugs?: string[] }>(
    await callDrafts({ slugs: ['hh-2'] }),
  );
  assert.equal(body.generated, 1, JSON.stringify(body));
  assert.deepEqual(body.slugs, ['hh-2']);
});

test('мусор в limit и slugs отвергается до записи', async () => {
  makeUser();
  loginAs({ id: 1 });
  makeResume();

  const bad = [
    { limit: 0 },
    { limit: '12' },
    { limit: -3 },
    { slugs: [] },
    { slugs: [''] },
    { slugs: 'hh-1' },
  ];
  for (const body of bad) {
    const res = await callDrafts(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    await res.text();
  }
  assert.deepEqual(db.prepare('SELECT COUNT(*) AS c FROM bookmarks').get(), { c: 0 });
});
