import test, { before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { loginAs, post, readJson, useInMemoryDb } from './helpers/route-session';
import {
  OWNER_DAILY_LIMIT,
  dailyLimitFor,
  hasTopAccess,
  isOwner,
  isPermanentFor,
  isPlanActive,
  planLabel,
  resumeLimitFor,
} from '../src/lib/plans';
import { originUrlIsPublisher } from '../src/lib/publisher';

/**
 * Вечный доступ создателя (users.role = 'owner').
 *
 * Роль — не тариф. Тариф покупается, истекает и гасится возвратом оплаты
 * (payments/entitlements.syncUserPlan пересобирает витрину users.plan заново),
 * поэтому доступ владельца, висющий на тарифе, гасился бы вместе с ним. Все
 * гейты кабинета обязаны спрашивать роль через планы.{dailyLimitFor,
 * resumeLimitFor,hasTopAccess,isPlanActive,isPermanentFor} — эти тесты и
 * проверяют, что на уровне роутов роль действительно доходит до проверки.
 */

let db: ReturnType<typeof import('../src/lib/db').createDatabase>;

before(async () => {
  useInMemoryDb();
  db = (await import('../src/lib/db')).db;
});

beforeEach(() => {
  // Дочерние таблицы раньше users: внешние ключи на users(id) есть у
  // apply_events, apply_outbox, sessions, oauth_states, telegram_codes, events.
  for (const table of [
    'apply_events',
    'apply_outbox',
    'sessions',
    'oauth_states',
    'telegram_codes',
    'events',
    'bookmarks',
    'resumes',
    'letters',
    'searches',
    'applications',
    'send_slots',
    'users',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.exec("DELETE FROM meta WHERE key LIKE 'pacing:%';");
  loginAs();
});

function makeUser(
  id: number,
  over: { email?: string; plan?: string; expires?: number | null; role?: 'user' | 'owner' } = {},
): void {
  const { email = `o${id}@example.test`, plan = 'none', expires = null, role = 'user' } = over;
  db.prepare(
    `INSERT INTO users (id, email, password_hash, plan, plan_expires_at, role, created_at, email_verified)
     VALUES (?,?,'h',?,?,?,?,1)`,
  ).run(id, email, plan, expires ?? null, role, Date.now());
}

/** Владелец и в сессии, и в строке БД: часть роутов перечитывает users. */
function loginAsOwner(over: { id?: number; plan?: string; expires?: number | null } = {}): number {
  const id = over.id ?? 1;
  makeUser(id, { plan: over.plan ?? 'none', expires: over.expires ?? null, role: 'owner' });
  loginAs({ id, plan: over.plan ?? 'none', plan_expires_at: over.expires ?? null, role: 'owner' });
  return id;
}

function makeResume(userId: number): number {
  return Number(
    db
      .prepare('INSERT INTO resumes (user_id, title, content, created_at, updated_at) VALUES (?,?,?,?,?)')
      .run(userId, 'Резюме', 'Опыт работы\n- React', Date.now(), Date.now()).lastInsertRowid,
  );
}

function seedVacancy(slug: string, company = 'Яндекс'): void {
  db.prepare(
    `INSERT INTO vacancies (slug, source, source_id, title, company, salary, salary_min, salary_max,
       level, format, city, posted, published_at, category, about, requirements, bonus,
       contact_email, contact_phone, fetched_at)
     VALUES (?, 'hh', ?, 'React-разработчик', ?, '200000', 200000, 300000,
       'Middle', 'Удалённо', 'Санкт-Петербург', 'сегодня', ?, 'Разработка', 'Требуются: React',
       '["React"]', '[]', NULL, NULL, ?)`,
  ).run(slug, slug, company, Date.now(), Date.now());
}

// ------------------------------------------------------------------ уровень lib

test('форк не получает доступ создателя без подписки', () => {
  const prev = process.env.EZOFFER_PUBLISHER;
  process.env.EZOFFER_PUBLISHER = '0';
  try {
    assert.equal(isOwner({ role: 'owner' }), false);
    assert.equal(isPlanActive({ role: 'owner', plan: 'none', plan_expires_at: null }), false);
    assert.equal(dailyLimitFor({ role: 'owner', plan: 'none', plan_expires_at: null }), 0);
  } finally {
    if (prev === undefined) delete process.env.EZOFFER_PUBLISHER;
    else process.env.EZOFFER_PUBLISHER = prev;
  }
});

test('льгота только у origin оригинала', () => {
  assert.equal(originUrlIsPublisher('https://github.com/ssrjkk/ezzoffer.git'), true);
  assert.equal(originUrlIsPublisher('git@github.com:ssrjkk/ezzoffer.git'), true);
  assert.equal(originUrlIsPublisher('https://github.com/other/ezzoffer.git'), false);
  assert.equal(originUrlIsPublisher('https://github.com/ssrjkk/ezzoffer-fork.git'), false);
});

test('создатель активен при пустом тарифе', () => {
  assert.equal(isOwner({ role: 'owner' }), true);
  assert.equal(isOwner({ role: 'user' }), false);
  assert.equal(isOwner({}), false, 'старый снимок пользователя без роли');
  assert.equal(isOwner(undefined), false);
  assert.equal(isPlanActive({ role: 'owner', plan: 'none', plan_expires_at: null }), true);
});

test('роль не зависит от витрины плана: возврат оплаты доступ не гасит', () => {
  /*
   * Главный смысл роли. syncUserPlan после возврата пишет plan='none' и
   * обнуляет срок; если бы вечный доступ держался на план-строке, создатель
   * терял бы сервис ровно в момент платёжной операции.
   */
  const owner = { role: 'owner' as const, plan: 'none', plan_expires_at: null };
  assert.equal(isPlanActive(owner), true);
  assert.equal(dailyLimitFor(owner), OWNER_DAILY_LIMIT);
  assert.equal(resumeLimitFor(owner), 0);
  assert.equal(hasTopAccess(owner), true);
  // Обычный человек с тем же plan='none' — ничего нет.
  const plain = { role: 'user' as const, plan: 'none', plan_expires_at: null };
  assert.equal(isPlanActive(plain), false);
  assert.equal(dailyLimitFor(plain), 0);
  assert.equal(hasTopAccess(plain), false);
});

test('лимиты создателя и обычного пользователя считаются раздельно', () => {
  assert.equal(dailyLimitFor({ role: 'user', plan: 'pro', plan_expires_at: null }), 100);
  assert.equal(dailyLimitFor({ role: 'user', plan: 'expert', plan_expires_at: null }), 250);
  assert.equal(
    dailyLimitFor({ role: 'owner', plan: 'start', plan_expires_at: null }),
    OWNER_DAILY_LIMIT,
    'создатель на дешёвом тарифе не обязан жить его лимитом',
  );
  assert.ok(OWNER_DAILY_LIMIT > 250, 'потолок создателя обязан превышать самый щедрый тариф');
  assert.ok(Number.isFinite(OWNER_DAILY_LIMIT), 'Infinity в JSON превращается в null');
  assert.equal(resumeLimitFor({ role: 'user', plan: 'start', plan_expires_at: null }), 5);
  assert.equal(resumeLimitFor({ role: 'user', plan: 'expert', plan_expires_at: null }), 0);
});

test('привилегии топ-тарифа и бессрочность', () => {
  assert.equal(hasTopAccess({ role: 'user', plan: 'expert-7', plan_expires_at: null }), true);
  assert.equal(hasTopAccess({ role: 'user', plan: 'pro', plan_expires_at: null }), false);
  assert.equal(isPermanentFor({ role: 'owner', plan: 'none', plan_expires_at: null }), true);
  assert.equal(isPermanentFor({ role: 'user', plan: 'beta_life', plan_expires_at: null }), true);
  assert.equal(isPermanentFor({ role: 'user', plan: 'pro', plan_expires_at: null }), false);
});

test('подпись создателя важнее названия тарифа', () => {
  assert.equal(planLabel({ plan: 'pro', role: 'owner' }), 'Создатель · вечный доступ');
  assert.equal(planLabel({ plan: 'pro', role: 'user' }), 'Про');
  assert.equal(planLabel({ plan: 'start-7' }), 'Старт (7 дн.)', 'без роли подпись не меняется');
});

// ----------------------------------------------------------------------- схема

test('свежая схема: role с дефолтом user и CHECK', () => {
  const cols = db.prepare('PRAGMA table_info(users)').all() as {
    name: string;
    dflt_value: string | null;
  }[];
  const role = cols.find((c) => c.name === 'role');
  assert.ok(role, 'в users нет колонки role');
  assert.match(role.dflt_value ?? '', /user/, `дефолт обязан быть 'user', а не ${role.dflt_value}`);
});

test('CHECK отвергает роли, которых нет в модели', () => {
  makeUser(11, { email: 'chk@example.test' });
  assert.throws(
    () => db.prepare("UPDATE users SET role = 'admin' WHERE id = 11").run(),
    'роль admin записалась без ошибки',
  );
  assert.throws(() => db.prepare("UPDATE users SET role = NULL WHERE id = 11").run());
});

test('старая база без role мигрирует в user, а не в owner', async () => {
  const old = new Database(':memory:');
  try {
    old.exec(
      'CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL, password_hash TEXT NOT NULL);',
    );
    old.prepare("INSERT INTO users (email, password_hash) VALUES ('o@ld','h')").run();
    const cols = old.prepare('PRAGMA table_info(users)').all() as { name: string }[];
    assert.ok(!cols.some((c) => c.name === 'role'), 'предусловие: колонки role нет');
    const { migrateUserRole } = await import('../src/lib/db-migrations');
    migrateUserRole(old);
    const row = old.prepare('SELECT role FROM users').get() as { role: string };
    assert.equal(row.role, 'user', 'существующие аккаунты не получают вечный доступ молча');
    // Идемпотентность: ALTER на уже существующую колонку бросил бы «duplicate column».
    migrateUserRole(old);
    assert.equal((old.prepare('SELECT role FROM users').get() as { role: string }).role, 'user');
  } finally {
    old.close();
  }
});

// --------------------------------------------------------------------- владельцы

test('OWNER_EMAIL помечает аккаунт создателем и повторный старт ничего не меняет', async () => {
  const { markOwnerFromEnv } = await import('../src/lib/bootstrap');
  makeUser(21, { email: 'Founder@Example.test' });
  makeUser(22, { email: 'other@example.test' });
  const saved = process.env.OWNER_EMAIL;
  try {
    process.env.OWNER_EMAIL = '';
    assert.equal(await markOwnerFromEnv(), 0, 'пустой OWNER_EMAIL обязан ничего не менять');

    // Регистр не важен: почту вводит человек.
    process.env.OWNER_EMAIL = '  founder@example.test ';
    assert.equal(await markOwnerFromEnv(), 1, 'владельца не пометили');
    assert.equal(
      (db.prepare('SELECT role FROM users WHERE id = 21').get() as { role: string }).role,
      'owner',
    );
    assert.equal(
      (db.prepare('SELECT role FROM users WHERE id = 22').get() as { role: string }).role,
      'user',
      'посторонний аккаунт получил роль',
    );
    assert.equal(await markOwnerFromEnv(), 0, 'повторная выдача не идемпотентна');

    process.env.OWNER_EMAIL = 'ghost@example.test';
    assert.equal(await markOwnerFromEnv(), 0, 'несуществующая почта не должна ничего менять');

    /*
     * Регресс escalation: сменить email на OWNER_EMAIL может любой, кто знает
     * свой пароль. Роль выдаётся только подтверждённому адресу, иначе такой
     * человек становился бы создателем при ближайшем рестарте.
     */
    makeUser(24, { email: 'thief@example.test' });
    db.prepare('UPDATE users SET email_verified = 0 WHERE id = 24').run();
    process.env.OWNER_EMAIL = 'thief@example.test';
    assert.equal(
      await markOwnerFromEnv(),
      0,
      'неподтверждённая почта получила роль создателя',
    );
    assert.equal(
      (db.prepare('SELECT role FROM users WHERE id = 24').get() as { role: string }).role,
      'user',
    );
  } finally {
    if (saved === undefined) delete process.env.OWNER_EMAIL;
    else process.env.OWNER_EMAIL = saved;
  }
});

test('выдача роли не трогает тарифную витрину', async () => {
  const { markOwnerFromEnv } = await import('../src/lib/bootstrap');
  makeUser(23, { email: 'keep@example.test', plan: 'start-7', expires: Date.now() + 86_400_000 });
  const saved = process.env.OWNER_EMAIL;
  try {
    process.env.OWNER_EMAIL = 'keep@example.test';
    await markOwnerFromEnv();
    const row = db.prepare('SELECT plan, plan_expires_at FROM users WHERE id = 23').get() as {
      plan: string;
      plan_expires_at: number;
    };
    assert.equal(row.plan, 'start-7', 'роль перезаписала тариф');
    assert.ok(row.plan_expires_at > Date.now(), 'роль обнулила срок тарифа');
  } finally {
    if (saved === undefined) delete process.env.OWNER_EMAIL;
    else process.env.OWNER_EMAIL = saved;
  }
});

// -------------------------------------------------------------------- уровень API

test('POST /api/applications: создатель проходит гейт тарифа при plan=none', async () => {
  /*
   * Демо-режим оставлен включённым: его проверка стоит ПОСЛЕ тарифного гейта
   * и дневного лимита, поэтому «демо» в ответе означает, что гейты тарифа
   * создатель прошёл — и ни один запрос не уходит на hh.ru.
   */
  loginAsOwner({ id: 31 });
  seedVacancy('hh-owner-1');
  const { resetCatalogCache } = await import('../src/lib/vacancies');
  resetCatalogCache();

  const { POST } = await import('../src/app/api/applications/route');
  const res = await POST(post({ jobSlug: 'hh-owner-1' }));
  const body = await readJson<{ error?: string }>(res);
  assert.doesNotMatch(
    body.error ?? '',
    /активируйте|тариф/i,
    `создателя остановил тарифный гейт: ${res.status} ${body.error}`,
  );
  assert.match(body.error ?? '', /демо-режиме/, `отклик дошёл не до той ветки: ${body.error}`);

  // Тот же запрос без роли обязан остановиться ровно на тарифном гейте.
  makeUser(32, { email: 'plain@example.test', plan: 'none' });
  loginAs({ id: 32, plan: 'none', plan_expires_at: null });
  const plain = await POST(post({ jobSlug: 'hh-owner-1' }));
  assert.equal(plain.status, 403, `обычный пользователь прошёл без тарифа: ${plain.status}`);
  assert.match((await readJson<{ error?: string }>(plain)).error ?? '', /активируйте/i);
});

test('POST /api/resumes: создатель не ограничен лимитом резюме', async () => {
  const id = loginAsOwner({ id: 33, plan: 'start' });
  const { POST } = await import('../src/app/api/resumes/route');
  for (let i = 0; i < 7; i++) {
    const res = await POST(post({ title: `Резюме ${i}`, content: 'текст' }));
    assert.notEqual(res.status, 403, `создателя порезали на ${i + 1}-м резюме`);
  }
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS c FROM resumes WHERE user_id = ?').get(id) as { c: number }).c,
    7,
  );

  // Контроль: тот же plan='start' без роли режется после пятого (гейт `c >= limit`).
  makeUser(34, { email: 'plain2@example.test', plan: 'start' });
  loginAs({ id: 34, plan: 'start', plan_expires_at: Date.now() + 86_400_000 });
  for (let i = 0; i < 5; i++) {
    const ok = await POST(post({ title: `R${i}`, content: 'текст' }));
    assert.equal(ok.status, 201, `пятерка резюме не прошла: ${ok.status}`);
  }
  const sixth = await POST(post({ title: 'R6', content: 'текст' }));
  assert.equal(sixth.status, 403, 'лимит резюме перестал работать');
  assert.match((await readJson<{ error?: string }>(sixth)).error ?? '', /5 резюме/);
});

test('POST improve: ai-first доступно создателю без топ-тарифа', async () => {
  const id = loginAsOwner({ id: 35, plan: 'none' });
  const rid = makeResume(id);
  const { POST } = await import('../src/app/api/resumes/[id]/improve/route');
  const res = await POST(post({ mode: 'ai-first' }), {
    params: Promise.resolve({ id: String(rid) }),
  });
  // Текст читается один раз: readJson после res.text() увидел бы пустое тело.
  const text = await res.text();
  assert.doesNotMatch(text, /доступна на тарифе/, `создателя отправил на оплату тариф`);
  assert.notEqual(res.status, 402, `ai-first для создателя требует тариф: ${res.status}`);
  assert.equal(res.status, 200, `улучшение создателя: ${res.status} ${text.slice(0, 200)}`);
  // Без AI_API_KEY провайдер недоступен — честный откат на правила, как у Эксперта.
  assert.equal((JSON.parse(text) as { engine?: string }).engine, 'rules');
});

test('POST /api/trial: создателю не нужен пробник, и plan остаётся как был', async () => {
  const id = loginAsOwner({ id: 36, plan: 'none' });
  const { POST } = await import('../src/app/api/trial/route');
  const res = await POST();
  assert.equal(res.status, 409, `пробник выдан создателю: ${res.status}`);
  assert.match((await readJson<{ error?: string }>(res)).error ?? '', /уже/i);
  assert.equal(
    (db.prepare('SELECT plan FROM users WHERE id = ?').get(id) as { plan: string }).plan,
    'none',
    'пробник затёр витрину создателя',
  );
});
