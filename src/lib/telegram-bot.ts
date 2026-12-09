import { mainKeyboard, commandKeyboard, keyboardFor, slugHash, DYNAMIC_LABELS } from './telegram-keyboard';
import { handleAdminMessage, handleAdminCallback, handleAdminGrant, handleAdminClear } from './telegram-admin';

// Реэкспорт: клавиатуры живут в отдельном модуле, но это часть бота, и
// потребители (тесты, превью) обращаются к telegram-bot.
export { mainKeyboard, commandKeyboard, keyboardFor, slugHash };

import { db, type User } from './db';
import { getStats } from './stats';
import { isPlanActive, planLabel } from './plans';
import { getCatalog, getVacancyBySlug } from './vacancies';
import { prepareInterview } from './interview';
import { nextActions } from './pipeline';
import { matchesSearch, skillsByVacancy } from './matcher';
import { applyToVacancy, getUserResumes, blockedUntil, blockedReason } from './autoapply';
import { rankVacancies } from './resume-targeting';
import { DEMO_MODE_BRIEF, isLiveMode } from './user-mode';
import type { Vacancy } from './vacancies/types';
import {
  sendTelegramMessage,
  unlinkChat,
  userByChatId,
  linkChatByCode,
  answerCallbackQuery,
  editTelegramMessage,
  escapeHtml,
  type InlineKeyboard,
} from './telegram';
import { BOT_COMMANDS, BOT_MESSAGES } from './bot-data';
import { computeSkillGaps } from './skill-gaps';
import { findGigs } from './gigs';
import { learningPath } from './learning-paths';
import { logError } from './logger';

/**
 * Обработчик апдейтов Telegram.
 *
 * Команды бот исполняет через те же функции, что и кабинет (getStats, matchesSearch,
 * флаг autoapply_paused), поэтому цифры в чате и на сайте всегда совпадают.
 */

export type TelegramUpdate = {
  update_id?: number;
  message?: {
    message_id?: number;
    chat?: { id?: number | string };
    text?: string;
    from?: { first_name?: string; username?: string };
  };
  /**
   * Нажатие кнопки под сообщением.
   *
   * Отдельный вид апдейта: у него нет `text`, и без этой ветки бот молчал бы
   * на любое нажатие. Для человека это выглядит как сломанная кнопка.
   */
  callback_query?: {
    id?: string;
    data?: string;
    message_id?: number;
    chat?: { id?: number | string };
    message?: { message_id?: number; chat?: { id?: number | string } };
  };
};

/**
 * Дедупликация апдейтов — единая точка: первичный ключ tg_inbox.
 *
 * Раньше здесь жили три механизма сразу: in-memory Set в этом файле, его
 * копия в meta (`tg:seen-updates`, последние 1000 id) и отдельный INSERT OR
 * IGNORE в вебхуке. Они дублировали друг друга и расходились по краям:
 * Set забывал старые id (повтор через 1001 сообщение считался новым),
 * а meta-список никто не чистил. Теперь арбитр один — строка inbox:
 * повторный update_id отклоняется ключом, обработанные чистятся через сутки.
 *
 * handleUpdate сознательно БЕЗ проверки повторов: его зовёт только
 * processInbox (строка уже занята) и тесты. Кто проверяет — тот и владеет.
 */

/** Сколько раз битый апдейт повторить, прежде чем сдаться. */
const INBOX_MAX_ATTEMPTS = 5;

/**
 * Давность заявки, после которой она считается брошенной.
 *
 * kill -9 между claim и finish оставлял строки с claimed_at навсегда: выборка
 * видела только NULL, и команда пользователя терялась молча — бот «не отвечал»
 * безо всяких ошибок в логах. Заявки старше TTL разбираются заново, как
 * свободные. 5 минут с запасом: разбор одного апдейта — секунды.
 */
const INBOX_CLAIM_TTL_MS = 5 * 60 * 1000;

/**
 * Разбор очереди входящих апдейтов Telegram.
 *
 * Вебхук только складывает тело в tg_inbox и отвечает 200: сетевая работа
 * (ответы, hh-вызовы из /отклик) идёт здесь, в тике планировщика, а не в
 * HTTP-запросе от Telegram. Раньше handleUpdate выполнялся прямо в вебхуке:
 * долгий ответ приводил к ретраям, а ретраи — к риску отключения вебхука
 * со стороны Telegram.
 *
 * Захват пачки — одним statement (UPDATE ... WHERE update_id IN (SELECT ...)):
 * два процесса не разберут одну строку. Неудача сбрасывает заявку (claimed_at
 * в NULL) для повтора; после INBOX_MAX_ATTEMPTS попыток строка помечается
 * выполненной, чтобы одно битое сообщение не крутилось вечно.
 */
export async function processInbox(limit = 20): Promise<{ processed: number; failed: number }> {
  /*
   * Токен заявки — время плюс случайный хвост, а не счётчик процесса.
   *
   * Раньше заявка метилась `now*1000 + seq%1000`, где seq жил в памяти
   * процесса: два процесса в одну миллисекунду с одинаковым seq ставили
   * одинаковую метку, и второй SELECT забирал строки первого — один апдейт
   * разбирался дважды. Случайные 6 цифр дают коллизию ~1e-6 на пару вызовов
   * в одну мс; миллисекунды доминируют, поэтому монотонность и отсечение
   * протухших claim'ов сравнением токенов сохраняются.
   */
  const now = Date.now();
  const token = now * 1_000_000 + Math.floor(Math.random() * 1_000_000);
  // Токен монотонный со временем (миллисекунды доминируют), поэтому протухший
  // claim отсекается сравнением токенов: заявка старше TTL считается свободной.
  const staleBefore = (now - INBOX_CLAIM_TTL_MS) * 1_000_000;
  const size = Math.min(Math.max(1, Math.floor(limit)), 100);
  db.prepare(
    `UPDATE tg_inbox SET claimed_at = ? WHERE update_id IN (
       SELECT update_id FROM tg_inbox
       WHERE (claimed_at IS NULL OR claimed_at < ?) AND done_at IS NULL AND attempts < ?
       ORDER BY update_id LIMIT ?
     )`,
  ).run(token, staleBefore, INBOX_MAX_ATTEMPTS, size);
  const rows = db
    .prepare('SELECT update_id, body, attempts FROM tg_inbox WHERE claimed_at = ?')
    .all(token) as { update_id: number; body: string; attempts: number }[];

  let processed = 0;
  let failed = 0;
  for (const row of rows) {
    let update: TelegramUpdate | null = null;
    try {
      const parsed: unknown = JSON.parse(row.body);
      if (parsed && typeof parsed === 'object' && 'update_id' in parsed) {
        update = parsed as TelegramUpdate;
      }
    } catch {
      update = null;
    }
    if (!update || typeof update.update_id !== 'number') {
      finishInboxRow(row.update_id);
      failed++;
      continue;
    }
    try {
      const res = await handleUpdate(update);
      if (res === false) {
        // Команда выполнена, а ответ не ушёл (сбой сети к Telegram).
        // Раньше заявку отпускали без счёта — и вечный 400 («chat not found»,
        // заблокировавший бота) крутил отправку каждый тик бесконечно.
        // Теперь попытка считается: после INBOX_MAX_ATTEMPTS строка закрывается.
        db.prepare(
          'UPDATE tg_inbox SET attempts = attempts + 1, claimed_at = NULL WHERE update_id = ?',
        ).run(row.update_id);
        if (row.attempts + 1 >= INBOX_MAX_ATTEMPTS) {
          finishInboxRow(row.update_id);
        }
        failed++;
        continue;
      }
      finishInboxRow(row.update_id);
      processed++;
    } catch (err) {
      logError('telegram:inbox', err instanceof Error ? err : new Error(String(err)), {
        updateId: row.update_id,
      });
      if (row.attempts + 1 >= INBOX_MAX_ATTEMPTS) {
        finishInboxRow(row.update_id);
      } else {
        db.prepare(
          'UPDATE tg_inbox SET attempts = attempts + 1, claimed_at = NULL WHERE update_id = ?',
        ).run(row.update_id);
      }
      failed++;
    }
  }
  return { processed, failed };
}

function finishInboxRow(updateId: number): void {
  db.prepare('UPDATE tg_inbox SET done_at = ?, claimed_at = NULL WHERE update_id = ?').run(
    Date.now(),
    updateId,
  );
}

export type Reply = {
  text: string;
  action?: BotAction;
  /** Кнопки под сообщением; undefined — сообщение без кнопок. */
  keyboard?: InlineKeyboard;
};

/**
 * Что команда должна сделать помимо текста.
 *
 * Раньше здесь были только `link` и `unlink`, а `/пауза` и `/отклик`
 * отвечали текстом, не выполняя обещанного. Сайт при этом рекламировал
 * «Мгновенная остановка» и «Отклик с персонализацией».
 */
export type BotAction =
  | 'link'
  | 'unlink'
  | 'pause'
  | 'resume'
  | { kind: 'apply'; vacancy: Vacancy }
  | { kind: 'interview'; page: number }
  | { kind: 'bookmarks'; page: number }
  | { kind: 'tips' };

/** Сколько вопросов помещается в одно сообщение. */
const INTERVIEW_PAGE = 3;

/** Сколько вакансий помещается в одно сообщение избранного. */
const BOOKMARK_PAGE = 6;

/**
 * Последний отклик, к которому есть вакансия в каталоге.
 *
 * Берётся последний: человек готовится к тому, куда его позвали или куда он
 * только что откликнулся, а не к произвольному отклику трёхдневной давности.
 */
/*
 * Алиас `resume_id AS resumeId` — не косметика.
 *
 * Здесь был `SELECT job_slug AS slug, resume_id`, а тип объявлялся как
 * `{ slug: string; resumeId: string | null }`. Приведение типа в TypeScript не
 * проверяется, поэтому ошибка прошла компиляцию: в объекте лежал
 * `resume_id`, а читался `last.resumeId` — всегда `undefined`.
 *
 * Дальше `resumeForPrep(user.id, undefined)` молча уходил на «последнее
 * обновлённое резюме». То есть подготовка к собеседованию из Telegram всегда
 * строилась не по тому резюме, которое компания видела, а по случайному, и
 * человек об этом не узнавал: вопросы выглядят осмысленно, просто чужие.
 *
 * Ровно та же ошибка была в api/applications/[id]/interview, там её
 * исправили, а до телеграма не добрались.
 */
function lastApplicable(userId: number): { slug: string; resumeId: string | null } | null {
  return (
    (db
      .prepare(
        `SELECT job_slug AS slug, resume_id AS resumeId FROM applications
         WHERE user_id = ? AND withdrawn = 0
         ORDER BY sent_at DESC LIMIT 1`,
      )
      .get(userId) as { slug: string; resumeId: string | null } | undefined) ?? null
  );
}

/** Резюме, отправленное в этом отклике, с откатом на последнее обновлённое. */
function resumeForPrep(
  userId: number,
  hhId: string | null,
): { title: string; content: string } | null {
  const found = (
    hhId
      ? db
          .prepare('SELECT title, content FROM resumes WHERE user_id = ? AND hh_id = ?')
          .get(userId, hhId)
      : undefined
  ) as { title: string; content: string } | undefined;
  if (found) return found;
  return (
    (db
      .prepare(
        'SELECT title, content FROM resumes WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1',
      )
      .get(userId) as { title: string; content: string } | undefined) ?? null
  );
}

/**
 * Подготовка к собеседованию по последнему отклику.
 *
 * Считается той же функцией, что и на сайте, — вопросы строятся из вакансии и
 * из того резюме, которое компания уже видела, а не из общего списка. Разница
 * между «вопросы к вакансии» и «вопросы к вашему резюме на эту вакансию» ровно
 * та, ради которой подготовка вообще нужна.
 */
function interviewReply(user: User, page: number): Reply {
  const last = lastApplicable(user.id);
  if (!last) {
    return {
      text: [
        'Пока нечего готовить — нет ни одного отклика.',
        '',
        'Сначала отправьте отклик: /подбор, затем кнопка под вакансией. После этого здесь появятся вопросы именно по вашему резюме на эту позицию.',
      ].join('\n'),
      keyboard: mainKeyboard(),
    };
  }

  const vacancy = getVacancyBySlug(last.slug);
  if (!vacancy) {
    return {
      text: [
        'Последний отклик — на вакансию, которой больше нет в каталоге.',
        '',
        'Скорее всего, её сняли на hh. Подготовьтесь к следующей: /подбор.',
      ].join('\n'),
      keyboard: mainKeyboard(),
    };
  }

  const resume = resumeForPrep(user.id, last.resumeId);
  if (!resume) {
    return {
      text: [
        'Нет резюме — готовиться не к чему.',
        '',
        'Добавьте резюме в кабинете: /dashboard/resumes. Подготовка строится по нему.',
      ].join('\n'),
      keyboard: mainKeyboard(),
    };
  }

  const prep = prepareInterview(vacancy, resume.content, resume.title);
  const pages = Math.max(1, Math.ceil(prep.questions.length / INTERVIEW_PAGE));
  const safePage = Math.min(Math.max(1, page), pages);
  const from = (safePage - 1) * INTERVIEW_PAGE;
  const chunk = prep.questions.slice(from, from + INTERVIEW_PAGE);

  const lines = [
    `<b>Собеседование: ${escapeHtml(vacancy.title)}</b>`,
    escapeHtml(vacancy.company),
    '',
  ];

  // Козыри и пробелы идут до вопросов: это то, что человек должен знать наизусть.
  if (prep.strongCards.length > 0) {
    lines.push(`<b>Сильные стороны</b>: ${escapeHtml(prep.strongCards.slice(0, 4).join(', '))}`);
  }
  if (prep.riskyGaps.length > 0) {
    lines.push(
      `<b>Спросят, а в резюме нет</b>: ${escapeHtml(prep.riskyGaps.slice(0, 4).join(', '))}`,
    );
  }
  if (prep.achievements.length > 0) {
    lines.push('', '<b>Готовьте цифры</b>:');
    for (const a of prep.achievements) lines.push(`— ${escapeHtml(a)}`);
  }

  lines.push('', `<b>Вопросы ${safePage} из ${pages}</b>`);
  for (const q of chunk) {
    lines.push(`— ${escapeHtml(q.question)}`);
    lines.push(`  ${escapeHtml(q.hint)}`);
  }

  if (safePage < pages) {
    lines.push('', `Осталось вопросов: ${prep.questions.length - from - chunk.length}.`);
  }

  return {
    text: lines.join('\n'),
    keyboard: {
      inline_keyboard: [
        ...(safePage < pages
          ? [[{ text: DYNAMIC_LABELS.interviewMore, data: `interview:${safePage + 1}` }]]
          : []),
        [
          { text: 'Подбор вакансий', data: 'menu:search' },
          { text: 'Статистика', data: 'menu:stats' },
        ],
        // Выход всегда под рукой: без него со второй страницы вопросов
        // единственный путь — набирать команду вручную.
        [
          { text: 'Пауза', data: 'menu:pause' },
          { text: 'Помощь', data: 'menu:help' },
        ],
      ],
    },
  };
}

/**
 * Вакансия из избранного по хешу slug, а не по порядковому номеру.
 *
 * Номер указывал на N-ю строку ТЕКУЩЕГО списка: удаление или добавление между
 * показом и нажатием сдвигало строки, и отклик уходил на чужую вакансию.
 * Хеш привязан к конкретной вакансии. Совпадений обязано быть ровно одно:
 * ноль — вакансия убрана из избранного, несколько (коллизия хеша) — отказ
 * вместо угадайки.
 */
function resolveBookmark(
  userId: number,
  hash: string,
): { found: true; vacancy: Vacancy } | { found: false; inBookmarks: boolean } {
  if (!/^[0-9a-f]{8}$/.test(hash)) return { found: false, inBookmarks: false };
  const rows = db
    .prepare('SELECT job_slug FROM bookmarks WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId) as { job_slug: string }[];
  const hits = rows.filter((r) => slugHash(r.job_slug) === hash);
  if (hits.length !== 1) return { found: false, inBookmarks: false };
  /*
   * Запись в избранном — не гарантия, что вакансия есть в каталоге: внешние
   * вакансии чистятся через 7 дней без обновления. Раньше обе ветки сливались
   * в «нет в избранном», хотя запись на месте — пропали данные каталога.
   * Различаем, чтобы не врать человеку про его же список.
   */
  const vacancy = getVacancyBySlug(hits[0]!.job_slug);
  if (!vacancy) return { found: false, inBookmarks: true };
  return { found: true, vacancy };
}

/** Избранное: что человек отложил, чтобы вернуться. */
function bookmarksReply(user: User, page: number): Reply {
  const rows = db
    .prepare(
      'SELECT job_slug, created_at FROM bookmarks WHERE user_id = ? ORDER BY created_at DESC',
    )
    .all(user.id) as { job_slug: string; created_at: number }[];

  if (rows.length === 0) {
    return {
      text: [
        'В избранном пусто.',
        '',
        'Откладывайте вакансии, к которым хотите вернуться: список хранится отдельно от каталога и никуда не денется. Полный список отложенного: /dashboard/bookmarks.',
      ].join('\n'),
      keyboard: mainKeyboard(),
    };
  }

  const pages = Math.max(1, Math.ceil(rows.length / BOOKMARK_PAGE));
  const safePage = Math.min(Math.max(1, page), pages);
  const from = (safePage - 1) * BOOKMARK_PAGE;
  const chunk = rows.slice(from, from + BOOKMARK_PAGE);

  const lines = [`<b>Избранное</b> — ${rows.length}, страница ${safePage} из ${pages}`, ''];
  const buttons: InlineKeyboard['inline_keyboard'] = [];

  for (const [i, row] of chunk.entries()) {
    const vacancy = getVacancyBySlug(row.job_slug);
    const number = from + i + 1;
    if (!vacancy) {
      // Пропала из каталога (чистка через 7 дней без обновления), а не
      // обязательно с площадки: запись в избранном при этом цела.
      lines.push(`${number}. Вакансия пропала из каталога — возможно, её уже сняли с площадки`);
      continue;
    }
    lines.push(`${number}. ${escapeHtml(vacancy.title)} — ${escapeHtml(vacancy.company)}`);
    /*
     * Идентификатор — хеш slug, а не slug целиком и не номер. Slug целиком
     * (до 140 символов) рвал лимит callback_data в 64 байта: Telegram отклонял
     * запрос, и сообщение не уходило вообще. Номер указывал на N-ю строку
     * текущего списка и съезжал при любом изменении избранного.
     */
    const tag = slugHash(row.job_slug);
    buttons.push([
      { text: DYNAMIC_LABELS.bookmarkApply(number), data: `bookmarkApply:${tag}` },
      { text: DYNAMIC_LABELS.bookmarkRemove, data: `bookmarkRemove:${tag}` },
    ]);
  }

  if (safePage < pages)
    buttons.unshift([{ text: DYNAMIC_LABELS.bookmarksMore, data: `bookmarks:${safePage + 1}` }]);
  buttons.push([
    { text: 'Подбор вакансий', data: 'menu:search' },
    { text: 'Пауза', data: 'menu:pause' },
  ]);

  return { text: lines.join('\n'), keyboard: { inline_keyboard: buttons } };
}

/** Что делать прямо сейчас: подсказки строятся по фактическому состоянию. */
function tipsReply(user: User): Reply {
  const actions = nextActions(user.id);
  if (actions.length === 0) {
    /*
     * «Активные поиски есть» — проверяем, а не предполагаем.
     *
     * Поиски могли удалить или остановить, а старые отклики — разрешиться:
     * тогда действий ноль, поисков ноль, а текст утверждал обратное.
     * Человек читал «поиски есть», новых откликов не видел — и не знал, что
     * отправлять их нечему.
     */
    const activeSearches = (
      db
        .prepare('SELECT COUNT(*) AS c FROM searches WHERE user_id = ? AND active = 1')
        .get(user.id) as { c: number }
    ).c;
    return {
      text: [
        activeSearches > 0
          ? 'Сейчас ничего срочного: активные поиски есть, отклики идут.'
          : 'Сейчас ничего срочного, но активных поисков нет — новые отклики не отправляются.',
        '',
        activeSearches > 0 ? 'Посмотреть, что происходит: /статистика' : 'Создать поиск: /dashboard/jobs',
      ].join('\n'),
      keyboard: mainKeyboard(),
    };
  }

  const lines = ['<b>Что сделать сейчас</b>', ''];
  for (const action of actions.slice(0, 4)) {
    lines.push(`— ${escapeHtml(action.title)}`);
    if (action.detail) lines.push(`  ${escapeHtml(action.detail)}`);
  }
  return { text: lines.join('\n'), keyboard: mainKeyboard() };
}

/**
 * Пробелы в навыках.
 *
 * Тот же раздел, что на сайте, из тех же данных. В телефоне он полезнее, чем
 * на странице: человек узнаёт об отказе по пути на собеседование и хочет
 * понять, чего ему не хватило, не открывая ноутбук.
 *
 * Формат ограничен длиной сообщения: четыре первых пункта с объяснением и
 * одним тем, что делать по каждому. Полный список с планами — на сайте.
 */
function skillsReply(user: User): Reply {
  const report = computeSkillGaps(user.id);

  if (!report.basis.resumeFound) {
    return {
      text: [
        '<b>Что закрыть в первую очередь</b>',
        '',
        'Пока нет резюме, список не собрать: неизвестно, чего в нём не хватает.',
        'Добавьте резюме в кабинете (/dashboard/resumes) — и список соберётся сам.',
      ].join('\n'),
      keyboard: mainKeyboard(),
    };
  }

  if (report.gaps.length === 0) {
    return {
      text: [
        '<b>Что закрыть в первую очередь</b>',
        '',
        report.basis.applications > 0
          ? `Пробелов не видно: всё, что требуют вакансии из вашего подбора, уже есть в резюме. Откликов разобрано: ${report.basis.applications}.`
          : 'Пробелов не видно, но откликов пока нет — список уточнится, как только они появятся.',
      ].join('\n'),
      keyboard: mainKeyboard(),
    };
  }

  const lines = ['<b>Что закрыть в первую очередь</b>', ''];
  for (const gap of report.gaps.slice(0, 4)) {
    lines.push(`— <b>${escapeHtml(gap.skill)}</b>: ${escapeHtml(gap.reason)}`);
    const path = learningPath(gap.skill);
    if (path) lines.push(`  Первым делом: ${escapeHtml(path.topics[0]?.topic ?? path.why)}`);
  }
  if (report.gaps.length > 4) {
    lines.push('', `И ещё ${report.gaps.length - 4} — полный список с планами: /dashboard/skills`);
  } else {
    lines.push('', 'Полный список с планами: /dashboard/skills');
  }

  return { text: lines.join('\n'), keyboard: mainKeyboard() };
}

/**
 * Подработка и фриланс.
 *
 * Из телефона человек обычно ищет именно это: «подработка», «фриланс», «заказы».
 * Раздел на сайте фильтрует по направлению и грейду, здесь — два входа:
 * общий список и подработка. Направление и грейд в боте не спрашиваются, потому
 * что ввод текста с телефона дороже, чем сама вакансия; список ограничен по
 * длине сообщения, а полный — на странице.
 */
function gigsReply(user: User, mode: 'подработка' | 'фриланс' | undefined): Reply {
  const gigs = findGigs({ mode, limit: 8 });

  if (gigs.length === 0) {
    const what =
      mode === 'фриланс'
        ? 'заказов'
        : mode === 'подработка'
          ? 'подработки'
          : 'подработки и заказов';
    return {
      text: [
        `<b>${escapeHtml(cap(what))}:</b> сейчас пусто`,
        '',
        'Это факт, а не сбой: источники конечны, и пустая лента означает, что на площадках сегодня тихо.',
        'Подработка обычно появляется в течение дня. Полный каталог с фильтрами: /dashboard/gigs',
      ].join('\n'),
      keyboard: mainKeyboard(),
    };
  }

  const lines = [
    `<b>${mode === 'фриланс' ? 'Фриланс и заказы' : mode === 'подработка' ? 'Подработка' : 'Подработка и заказы'}</b>`,
    '',
  ];
  for (const [i, g] of gigs.entries()) {
    lines.push(`${i + 1}. ${escapeHtml(g.title)}`);
    const meta = [g.company, g.city, g.directionLabel, g.sourceLabel].filter(Boolean);
    if (meta.length) lines.push(`   ${escapeHtml(meta.join(' · '))}`);
  }
  // Остаток — отдельным запросом без лимита: показанное уже посчитано.
  const rest = Math.max(0, findGigs({ mode }).length - gigs.length);
  // «Ещё 0 в разделе» — мусорная строка: если показано всё, так и говорим.
  if (rest > 0) lines.push('', `Ещё ${rest} в разделе: /dashboard/gigs`);
  else lines.push('', 'Показаны все: полный список с фильтрами — /dashboard/gigs');
  lines.push('Заказы отправляются на самой площадке — автоматической отправки нет.');

  return { text: lines.join('\n'), keyboard: mainKeyboard() };
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Ставит и снимает паузу. Возвращает, изменилось ли что-то. */
function setPaused(user: User, paused: boolean): boolean {
  const result = db
    .prepare('UPDATE users SET autoapply_paused = ? WHERE id = ?')
    .run(paused ? 1 : 0, user.id);
  return result.changes > 0;
}

const HELP_HEAD = [
  'Привет! Я бот EZOffer — управляю откликами из Telegram.',
  '',
  'Команды:',
  ...BOT_COMMANDS.map((c) => `/${c.command} — ${c.title.toLowerCase()}`),
  '',
];
const HELP_LINK_FOOTER =
  'Сначала привяжите аккаунт: «Настройки → Telegram-бот» в кабинете (/dashboard/settings).';
const HELP = [...HELP_HEAD, HELP_LINK_FOOTER].join('\n');

const NOT_LINKED = [
  'Аккаунт не привязан.',
  '',
  'Чтобы связать: откройте в кабинете «Настройки → Telegram-бот» (/dashboard/settings),',
  'возьмите шестизначный код и пришлите сюда: /связать 123456',
].join('\n');

function fmt(n: number): string {
  return String(n);
}

function statsReply(user: User): string {
  const stats = getStats(user.id);
  const active = isPlanActive(user);

  if (!active) {
    return [
      `Тариф «${planLabel(user)}» истёк — автоотклики на паузе.`,
      '',
      'Продлите тариф в кабинете: /dashboard/settings',
    ].join('\n');
  }

  const lines = [
    `Тариф: ${planLabel(user)} · сегодня ${fmt(stats.today)}/${fmt(stats.todayLimit)}`,
    `Активных поисков: ${fmt(stats.activeSearches)}${user.autoapply_paused ? ' · на паузе ⏸' : ''}`,
    '',
    // Подпись — «Всего», а не «За 7 дней»: getStats считает sent/viewed/responded
    // за всё время. Раньше здесь стояло «За 7 дней», и человек читал накопленные
    // за месяцы цифры как недельные — воронка выглядела в разы лучше, чем есть.
    'Всего:',
    `Отправлено ${fmt(stats.sent)} · Просмотрено ${fmt(stats.viewed)} · Ответов ${fmt(stats.responded)}`,
    '',
    `Просмотры: ${fmt(stats.viewRate)}% · Ответы: ${fmt(stats.respondRate)}% · Приглашения: ${fmt(stats.inviteRate)}%`,
  ];
  /*
   * Ориентиры воронки из открытых разборов (~1 ответ на 10 откликов): только
   * когда выборки хватает, иначе цифры прыгают от каждого ответа. Формулировка
   * намеренно не обещает: это чужие средние для самопроверки.
   */
  if (stats.benchmarks.enough) {
    lines.push(
      '',
      `Ориентиры: ответы ${fmt(stats.benchmarks.replyRate)}% (обычно ~${fmt(stats.benchmarks.replyRef)}%), ` +
        `приглашения ${fmt(stats.benchmarks.inviteRate)}% (обычно ~${fmt(stats.benchmarks.inviteRef)}%)`,
    );
  }
  if (stats.hint) lines.push('', stats.hint);
  return lines.join('\n');
}

/**
 * Ответ на `/отклик`.
 *
 * Раньше здесь обещали «Запускаю отклики… Прогресс придёт сообщением», но
 * команда не делала ровно ничего: ни одного запроса, ни одного уведомления.
 * Человек нажимал и ждал откликов, которых не было. `notifyUser` и
 * `notifyAll` вообще не вызывались ниоткуда.
 *
 * Теперь команда работает: без номера показывает пронумерованный подбор,
 * с номером — отправляет один отклик через applyToVacancy, то есть тем же
 * кодом, что и плановый прогон.
 */
function applyReply(user: User, args: string): Reply {
  /*
   * Гейты (демо, тариф, пауза) стоят на ОТПРАВКЕ, а не на просмотре.
   *
   * Раньше они отсекали в начале функции: человек на паузе нажимал
   * «Подбор вакансий» и получал «Снимите паузу» — хотя смотреть список
   * ему ничего не мешало, а кабинете просмотр вакансий вообще без тарифа.
   * Пауза останавливает отправку, а не чтение: проверка — там, где номер
   * превращается в действие, ниже.
   */
  const searches = db
    .prepare(
      'SELECT * FROM searches WHERE user_id = ? AND active = 1 ORDER BY created_at DESC LIMIT 5',
    )
    .all(user.id) as Parameters<typeof matchesSearch>[1][];

  if (searches.length === 0) {
    return {
      text: 'Нет активных автопоисков — откликаться пока не на что. Создайте поиск: /dashboard/jobs',
    };
  }

  const catalog = getCatalog();
  const skills = skillsByVacancy(catalog);
  const resumes = getUserResumes(user.id);
  const seen = new Set<string>();
  const matched = catalog.filter(
    (v) =>
      v.source === 'hh' &&
      searches.some((s) => matchesSearch(v, s, skills.get(v.slug))) &&
      !seen.has(v.slug) &&
      seen.add(v.slug),
  );

  if (matched.length === 0) {
    return {
      text: [
        '<b>Подходящих вакансий на hh.ru пока нет.</b>',
        '',
        'Бот откликается только на вакансии hh.ru — на остальных площадках отклик делается вручную из кабинета.',
      ].join('\n'),
      keyboard: mainKeyboard(),
    };
  }

  /*
   * Нумерация — по совпадению с резюме, а не по порядку каталога.
   *
   * Иначе «/отклик 2» означал бы произвольную вакансию из выдачи (порядок
   * задаётся сортировкой по источнику и названию), и человек нажимал бы на
   * номер, не понимая, что выберет. Тот же порядок, что на сайте: сначала то,
   * что подходит лучше всего.
   */
  const ranked = rankVacancies(matched, resumes, skills);

  /*
   * Выбор номера: из команды (/отклик 2) или из кнопки (apply:2:<хеш>).
   *
   * Хеш сверяется с вакансией под тем же номером в ТЕКУЩЕМ ранжировании:
   * каталог между показом кнопок и нажатием успевает обновиться, номера
   * съезжают, и голый индекс отправлял бы отклик на чужую вакансию. При
   * расхождении отправки нет — человек нажимает ещё раз по свежему списку.
   * Команда без хеша (набрана вручную) сверке не подлежит: там человек сам
   * отвечает за номер, а список он только что видел.
   */
  const [indexRaw, indexHash] = args.trim().split(':');
  const index = Number(indexRaw);
  if (Number.isFinite(index) && Number.isInteger(index) && index >= 1) {
    /*
     * Отправка — и только она — требует живого режима, тарифа и снятой паузы.
     *
     * Порядок не формальный: человеку без тарифа помогает «активируйте
     * тариф», а человеку в демо-режиме с активным тарифом такой совет вводит
     * в заблуждение — он выполнит его и всё равно не отправит отклик.
     * Поэтому сначала режим, потом остальные препятствия.
     */
    if (!isLiveMode(user)) return { text: DEMO_MODE_BRIEF };
    if (!isPlanActive(user)) return { text: 'Сначала активируйте тариф или пробный период.' };
    if (user.autoapply_paused) {
      return { text: 'Автоотклики на паузе ⏸ Снимите паузу: /старт' };
    }
    const target = ranked[index - 1]?.vacancy;
    if (!target) {
      return {
        text: `В подборе только ${ranked.length} вакансий. Нажмите «Подбор вакансий», чтобы увидеть список.`,
        keyboard: mainKeyboard(),
      };
    }
    if (indexHash && slugHash(target.slug) !== indexHash) {
      return {
        text: [
          'Подбор обновился, пока вы выбирали: номера успели съехать.',
          'Нажмите «Подбор вакансий» ещё раз и выберите заново — отклик никуда не ушёл.',
        ].join('\n'),
        keyboard: mainKeyboard(),
      };
    }
    return { text: '', action: { kind: 'apply', vacancy: target } };
  }

  /*
   * Список показывается пятью лучшими, а не всеми: под каждым заголовком в
   * подбор попадают сотни вакансий, и список на двадцать строк в чате никто
   * не читает. Ограничение прямо названо, чтобы «показано 5» не читалось как
   * «показаны все».
   */
  const shown = ranked.slice(0, 5);
  const lines = [`<b>Подбор по вашим активным поискам</b>`, ''];
  for (const [i, r] of shown.entries()) {
    const v = r.vacancy;
    const match = r.ratio > 0 ? ` · навыков ${Math.round(r.ratio * 100)}%` : '';
    lines.push(
      `${i + 1}. ${escapeHtml(v.title)} — ${escapeHtml(v.company)}${v.salary ? ` · ${escapeHtml(v.salary)}` : ''}${match}`,
    );
  }
  if (ranked.length > shown.length) {
    lines.push('', `и ещё ${ranked.length - shown.length} — в кабинете виден полный список.`);
  }

  /*
   * Кнопки под списком, а не только команды.
   *
   * Команда «/отклик 2» требует помнить номер и угадывать, есть ли он вообще.
   * Кнопка ставит выбор рядом с названием вакансии, и промахнуться нельзя.
   *
   * Кнопок отправки нет, когда отправлять нельзя (пауза, тариф, демо).
   * Пауза останавливает отправку, а не чтение: список виден всегда, а вместо
   * кнопок честно сказано, что мешает отправке. Кнопки-пустышки, которые
   * отвечают ошибкой, хуже отсутствия кнопок — человек нажимает и получает
   * отказ вместо результата.
   */
  const sendBlockReason = !isLiveMode(user)
    ? 'Демо-режим: реальные отклики не уходят. Включите живой режим в «Настройках», чтобы откликаться.'
    : !isPlanActive(user)
      ? 'Без тарифа только просмотр: активируйте тариф или пробный период, чтобы откликаться.'
      : user.autoapply_paused
        ? 'Просмотр без отправки: автоотклики на паузе, снимите её командой /старт.'
        : null;
  if (sendBlockReason) lines.push('', sendBlockReason);
  return {
    text: lines.join('\n'),
    keyboard: keyboardFor(
      sendBlockReason ? [] : shown.map((r) => ({ title: r.vacancy.title, company: r.vacancy.company, slug: r.vacancy.slug })),
      [
        [
          { text: 'Статистика', data: 'menu:stats' },
          { text: 'Пауза', data: 'menu:pause' },
        ],
      ],
    ),
  };
}

/**
 * Латиница → кириллица для команд.
 *
 * Кнопка меню Telegram обязана быть латиницей (Bot API не принимает кириллицу
 * в `command`), а говорит бот по-русски. Без алиасов нажатие пункта меню слало
 * бы «Не знаю команду» — то есть меню, поставленное для удобства, ломало бы
 * каждую команду. Нормализация здесь, а не в replyFor: туда тесты ходят
 * напрямую с кириллицей, и дублировать там всю карту — значит держать две
 * правды об одном.
 */
const COMMAND_ALIASES: Record<string, string> = {
  podbor: 'подбор',
  poisk: 'подбор',
  otklik: 'отклик',
  statistika: 'статистика',
  sobesedovanie: 'собеседование',
  sobesa: 'собеса',
  izbrannoe: 'избранное',
  sovety: 'советы',
  navyki: 'навыки',
  podrabotka: 'подработка',
  frilans: 'фриланс',
  zakazy: 'заказы',
  pauza: 'пауза',
  svyazat: 'связать',
  vyiti: 'выйти',
  pomoshch: 'помощь',
  pomosh: 'помощь',
};

/** Разбирает команду и аргументы: "/поиск React удалённо" -> ["поиск", "React удалённо"]. */
export function parseCommand(text: string): { command: string; args: string } | null {
  const raw = text.trim();
  if (!raw.startsWith('/')) return null;
  const [head, ...rest] = raw.split(/\s+/);
  const rawCommand = head.slice(1).split('@')[0].toLowerCase();
  // 'start' не алиасится намеренно: у него свой ответ (статус), а у 'старт' —
  // действие (снять паузу). Смешать их — значит показывать статус вместо
  // возобновления или наоборот.
  const command = COMMAND_ALIASES[rawCommand] ?? rawCommand;
  return { command, args: rest.join(' ') };
}

/**
 * Пометка демо-режима (Фаза 1, задача 3: «та же пометка в боте»).
 *
 * В кабинете баннер появился, а бот молчал. Человек читает в мессенджере
 * «3 отклика, 1 приглашение» и не знает, что это демо-симуляция, а не
 * площадка. Принцип P1 требует, чтобы происхождение цифр было видно и там.
 *
 * Пометка идёт ПЕРВОЙ строкой, а не в конце: человек читает цифры раньше,
 * чем допишет до конца. Помечены текстом «демо», а не «beta» — «демо-версия»
 * читается как ограниченная функциональность и снимается как маркетинг.
 *
 * Неизвестный режим (старый пользователь без колонки mode, миграция не
 * прошла) считается НЕ live: молчать о происхождении цифр опаснее, чем
 * показать лишнюю плашку.
 */
export function withModeNotice(text: string, mode: 'demo' | 'live' | undefined): string {
  if (mode === 'live') return text;
  if (!text.trim()) return text;
  return (
    '<b>Демо-режим</b>\n' +
    'Цифры ниже демонстрационные: они не отражают ответы площадок.\n\n' +
    text
  );
}

/** Чистый расчёт ответа: без БД и сети — удобно тестировать. */
export function replyFor(command: string, args: string, user: User | null): Reply {
  switch (command) {
    case 'start':
      /*
       * Привязанному человеку справка «как привязаться» не нужна — ему нужен
       * статус: тариф, счётчик дня, пауза. Иначе /start после /связать
       * выглядит как «бот меня не узнал», и человек начинает сначала.
       */
      if (user) {
        const stats = getStats(user.id);
        const head = [
          `Тариф: ${planLabel(user)} · сегодня ${fmt(stats.today)}/${fmt(stats.todayLimit)}`,
          user.autoapply_paused
            ? 'Автоотклики на паузе ⏸ — верните кнопкой «Продолжить»'
            : 'Автоотклики идут по расписанию',
        ].join('\n');
        return { text: `${head}\n\n${HELP_HEAD.join('\n')}`, keyboard: mainKeyboard() };
      }
      return { text: HELP, keyboard: commandKeyboard() };
    case 'help':
    case 'помощь':
      return { text: HELP, keyboard: commandKeyboard() };

    case 'связать':
    case 'link':
      if (!args.trim()) return { text: 'Пришлите код: /связать 123456' };
      return { text: '', action: 'link' };

    case 'выйти':
    case 'logout':
      return { text: '', action: 'unlink' };

    default:
      break;
  }

  if (!user) return { text: NOT_LINKED };

  switch (command) {
    case 'статистика':
    case 'stats':
      return { text: statsReply(user), keyboard: mainKeyboard() };
    /*
     * Подготовка к собеседованию, избранное и подсказки.
     *
     * Всё это уже было в продукте, но доступно было только из кабинета: бот
     * умел найти вакансию и отправить отклик, а дальше человек оставался один
     * перед самым интересным — что спросят. Вопросы строятся из его же резюме
     * на эту вакансию, поэтому из телефона они не хуже, чем с сайта.
     */
    case 'собеседование':
    case 'собеса':
    case 'интервью':
    case 'interview':
      return interviewReply(user, 1);
    case 'избранное':
    case 'bookmarks':
    case 'favorites':
      return bookmarksReply(user, 1);
    case 'советы':
    case 'что делать':
    case 'next':
      return tipsReply(user);
    /*
     * Пробелы в навыках — тот же раздел, что на сайте.
     *
     * Раньше «повышение квалификации» было только на странице, и в боте её не
     * было вовсе: человек узнавал об отказе и оставался без ответа, что делать
     * дальше. Теперь список собирается из тех же данных и приходит в чат.
     */
    case 'навыки':
    case 'пробелы':
    case 'учиться':
    case 'skills':
      return skillsReply(user);
    /*
     * Подработка и заказы.
     *
     * Отдельная команда, а не фильтр внутри подбора: подработка и заказ — разные
     * вещи. Заказ это разовая задача без занятости и графика, и человек, который
     * пришёл за подработкой на вечер, не должен получать список разовых заказов.
     */
    case 'подработка':
    case 'подработки':
      // Обе раздела: справка обещает «частичная занятость и заказы», и команда
      // с названием «подработка» обязана показывать оба — иначе человек уходит
      // за подработкой и не видит заказов, а потом считает, что их нет.
      return gigsReply(user, undefined);
    case 'фриланс':
    case 'заказы':
      return gigsReply(user, 'фриланс');
    /*
     * Подбор и отклик — одна команда.
     *
     * Раньше их было три: /подбор показывал сводку по поискам, /поиск делал
     * то же самое, а /отклик — отдельный список. Человек получал три разных
     * экрана на один и тот же вопрос и не мог понять, где ему откликнуться.
     *
     * Теперь: без номера — список с кнопками, с номером — отклик на вакансию
     * из этого списка. Команда одна, поведение очевидное.
     */
    case 'подбор':
    case 'поиск':
    case 'search':
    case 'отклик':
    case 'apply':
      return applyReply(user, args);
    case 'пауза':
    case 'stop':
      return { text: '', action: 'pause' };
    case 'старт':
    case 'run':
    case 'resume':
      return { text: '', action: 'resume' };
    default:
      return { text: `Не знаю команду /${command}.\n\n${HELP}`, keyboard: commandKeyboard() };
  }
}

/**
 * Нажатие кнопки под сообщением.
 *
 * Отдельная ветка, потому что у колбэка нет текста: он приходит в
 * `callback_query`, и обработчик текстовых команд его просто игнорировал бы —
 * кнопка выглядела бы рабочей и не делала ничего.
 *
 * Ответ подтверждается всегда, даже при ошибке: иначе кнопка «часит» секунд
 * десять, и человек нажимает её повторно — то есть отправляет второй отклик.
 */
async function handleCallback(update: TelegramUpdate): Promise<boolean | null> {
  const cb = update.callback_query;
  if (!cb) return null;

  const chatId = cb.chat?.id ?? cb.message?.chat?.id;
  const data = cb.data ?? '';
  if (chatId === undefined) return null;
  const chat = String(chatId);

  const user = userByChatId(chat) ?? null;
  // Админ-кнопки разбираются до проверки привязки: владелец может не быть
  // привязан как пользователь, а чужим здесь всё равно только «недоступно».
  if (data === 'admin:overview' || data === 'admin:catalog' || data === 'admin:tokens') {
    return handleAdminCallback(chat, data, cb.id, cb.message_id);
  }
  if (!user) {
    if (cb.id) await answerCallbackQuery(cb.id, { text: 'Аккаунт не привязан' });
    return sendTelegramMessage(chat, NOT_LINKED, { keyboard: commandKeyboard(), html: true });
  }

  // Формат кнопок: `kind:value` или `kind:value:hash` (apply и избранное
  // несут хеш вакансии — см. slugHash: индекс без хеша указывал бы на N-ю
  // вакансию текущего списка, а не показанного).
  //
  const [kind, value, tag] = data.split(':');

  if (kind === 'menu') {
    const command =
      value === 'search'
        ? 'подбор'
        : value === 'stats'
          ? 'статистика'
          : value === 'interview'
            ? 'собеседование'
            : value === 'bookmarks'
              ? 'избранное'
              : value === 'pause'
                ? 'пауза'
                : value === 'resume'
                  ? 'старт'
                  : 'помощь';

    /*
     * Действие выполняется ДО правки сообщения.
     *
     * Обратный порядок был багом: правка возвращала true, обработчик на этом
     * выходил — и пауза не наступала. Кнопка выглядела работающей, а отклики
     * продолжали уходить. Ровно тот случай, который страшнее отсутствия
     * кнопки: человек нажимает «Пауза» и не получает откликов.
     */
    if (command === 'пауза' || command === 'старт') {
      if (cb.id) await answerCallbackQuery(cb.id);
      const text = togglePause(chat, command === 'пауза');
      if (cb.message_id !== undefined) {
        const changed = await editTelegramMessage(chat, cb.message_id, text, {
          keyboard: mainKeyboard(),
          html: true,
        });
        if (changed) return true;
      }
      return sendTelegramMessage(chat, text, { keyboard: mainKeyboard(), html: true });
    }

    const reply = replyFor(command, '', user);
    if (cb.id) await answerCallbackQuery(cb.id);

    // Пометка демо-режима — как в текстовых командах (см. handleUpdate):
    // кнопки шли мимо withModeNotice, и демо-аккаунт получал голые цифры.
    const text = withModeNotice(reply.text, user?.mode) || HELP;
    const changed =
      cb.message_id !== undefined
        ? await editTelegramMessage(chat, cb.message_id, text, {
            keyboard: reply.keyboard,
            html: true,
          })
        : false;

    if (changed) return true;
    return sendTelegramMessage(chat, text, { keyboard: reply.keyboard, html: true });
  }

  if (kind === 'interview' && value) {
    if (cb.id) await answerCallbackQuery(cb.id);
    const reply = interviewReply(user, Number(value) || 1);
    const text = reply.text;
    const changed =
      cb.message_id !== undefined
        ? await editTelegramMessage(chat, cb.message_id, text, {
            keyboard: reply.keyboard,
            html: true,
          })
        : false;
    if (changed) return true;
    return sendTelegramMessage(chat, text, { keyboard: reply.keyboard, html: true });
  }

  if (kind === 'bookmarks' && value) {
    if (cb.id) await answerCallbackQuery(cb.id);
    const reply = bookmarksReply(user, Number(value) || 1);
    const text = reply.text;
    const changed =
      cb.message_id !== undefined
        ? await editTelegramMessage(chat, cb.message_id, text, {
            keyboard: reply.keyboard,
            html: true,
          })
        : false;
    if (changed) return true;
    return sendTelegramMessage(chat, text, { keyboard: reply.keyboard, html: true });
  }

  if (kind === 'bookmarkRemove' && value) {
    if (cb.id) await answerCallbackQuery(cb.id, { text: 'Убрано' });
    // Удаление — по хешу, как и отклик: номер съезжает, а slug целиком
    // не влезает в лимит callback_data. Коллизия или отсутствие — отказ.
    const rows = db
      .prepare('SELECT job_slug FROM bookmarks WHERE user_id = ?')
      .all(user.id) as { job_slug: string }[];
    const hits = rows.filter((r) => slugHash(r.job_slug) === value);
    const removed =
      hits.length === 1
        ? db
            .prepare('DELETE FROM bookmarks WHERE user_id = ? AND job_slug = ?')
            .run(user.id, hits[0]!.job_slug)
        : { changes: 0 };
    if (removed.changes === 0) {
      return sendTelegramMessage(chat, 'Этой вакансии уже нет в избранном.', {
        keyboard: mainKeyboard(),
        html: true,
      });
    }
    const reply = bookmarksReply(user, 1);
    const text = `Убрано из избранного.\n\n${reply.text}`;
    const changed =
      cb.message_id !== undefined
        ? await editTelegramMessage(chat, cb.message_id, text, {
            keyboard: reply.keyboard,
            html: true,
          })
        : false;
    if (changed) return true;
    return sendTelegramMessage(chat, text, { keyboard: reply.keyboard, html: true });
  }

  if (kind === 'bookmarkApply' && value) {
    if (cb.id) await answerCallbackQuery(cb.id, { text: 'Отправляю…' });
    const resolved = resolveBookmark(user.id, value);
    if (!resolved.found) {
      const text = resolved.inBookmarks
        ? 'Вакансия пропала из каталога — её давно не обновляли. Найдите её через «Подбор вакансий» или откликнитесь с самой площадки.'
        : 'Этой вакансии больше нет в избранном или список изменился — откройте «Избранное» ещё раз и выберите заново.';
      if (cb.message_id !== undefined) {
        await editTelegramMessage(chat, cb.message_id, text, {
          keyboard: mainKeyboard(),
          html: true,
        });
      }
      return sendTelegramMessage(chat, text, { keyboard: mainKeyboard(), html: true });
    }
    return runApplyFromChat(chat, resolved.vacancy, cb.message_id);
  }

  if (kind === 'apply' && value) {
    if (cb.id) await answerCallbackQuery(cb.id, { text: 'Отправляю…' });
    const reply = applyReply(user, tag ? `${value}:${tag}` : value);
    const action = reply.action;
    // Сужение именно по kind: после появления других объектных действий
    // проверка «typeof === object» больше ничего не отсекала.
    if (!action || typeof action !== 'object' || action.kind !== 'apply') {
      const text = reply.text || 'Не удалось выбрать вакансию.';
      if (cb.message_id !== undefined) {
        await editTelegramMessage(chat, cb.message_id, text, {
          keyboard: mainKeyboard(),
          html: true,
        });
      }
      return sendTelegramMessage(chat, text, { keyboard: mainKeyboard(), html: true });
    }
    return runApplyFromChat(chat, action.vacancy, cb.message_id);
  }

  if (cb.id) await answerCallbackQuery(cb.id, { text: 'Кнопка устарела' });
  return sendTelegramMessage(chat, 'Эта кнопка из старого сообщения. Откройте подбор заново.', {
    keyboard: mainKeyboard(),
    html: true,
  });
}

/**
 * Обрабатывает один апдейт Telegram.
 * Возвращает результат отправки ответа (true — сообщение ушло).
 */
export async function handleUpdate(update: TelegramUpdate): Promise<boolean | null> {
  // Без проверки повторов: дедупликация — на первичном ключе tg_inbox,
  // handleUpdate вызывается только владельцем строки (processInbox) и тестами.
  if (update.callback_query) return handleCallback(update);

  const chatId = update.message?.chat?.id;
  const text = update.message?.text;
  if (chatId === undefined || !text) return null;

  const chat = String(chatId);
  const parsed = parseCommand(text);

  // Первое сообщение без команды — тоже приглашение.
  if (!parsed) {
    /*
     * Голые 6 цифр от непривязанного чата — это код из кабинета, который
     * человек прислал без «/связать»: требовать команду здесь — бюрократия
     * ради бюрократии. Привязанным чатам цифры не трогаем: у них это может
     * быть что угодно, а перебор кодов от чужого имени нам не нужен.
     */
    if (/^\d{6}$/.test(text.trim()) && !userByChatId(chat)) {
      return handleUpdate({
        update_id: update.update_id,
        message: { ...update.message, text: `/связать ${text.trim()}` },
      } as TelegramUpdate);
    }
    return sendTelegramMessage(chat, `Пришлите команду, например /start.\n\n${HELP}`);
  }

  /*
   * Админ-панель — до резолва пользователя: владелец проверяется по chat_id,
   * а не по привязке. Чужим handleAdminMessage отвечает неотличимо от опечатки.
   */
  if (parsed.command === 'admin') {
    return handleAdminMessage(chat);
  }
  if (parsed.command === 'выдать' || parsed.command === 'grant') {
    return handleAdminGrant(chat, parsed.args);
  }
  if (parsed.command === 'снять' || parsed.command === 'unplan') {
    return handleAdminClear(chat, parsed.args);
  }

  const replyingUser = userByChatId(chat) ?? null;
  const reply = replyFor(parsed.command, parsed.args, replyingUser);

  if (reply.action === 'link') {
    const linked = linkChatByCode(chat, parsed.args);
    if (!linked) {
      return sendTelegramMessage(
        chat,
        'Код не подошёл: он мог истечь или уже использован.\nВозьмите свежий код в кабинете: /dashboard/settings',
      );
    }
    return sendTelegramMessage(
      chat,
      [
        `Готово, ${linked.name || 'аккаунт'} привязан! ✅`,
        '',
        'Что доступно:',
        '— /подбор — вакансии по вашим критериям',
        '— /отклик 1 — откликнуться на вакансию №1 из подбора',
        '— /статистика — воронка откликов',
        '— /пауза и /старт — остановить и возобновить отправку',
        '',
        `Отклики отправляются по тарифу «${planLabel(linked)}» с человеческими паузами.`,
      ].join('\n'),
      // Дальше человек управляет кнопками, а не вспоминает команды: без
      // клавиатуры приветствие после привязки обрывалось на тексте.
      { keyboard: mainKeyboard() },
    );
  }

  if (reply.action === 'unlink') {
    const removed = unlinkChat(chat);
    return sendTelegramMessage(
      chat,
      removed > 0
        ? 'Чат отвязан. Привязать обратно можно в кабинете: /dashboard/settings'
        : 'Этот чат и так не был привязан.',
    );
  }

  if (reply.action === 'pause' || reply.action === 'resume') {
    if (!userByChatId(chat)) return sendTelegramMessage(chat, NOT_LINKED);
    return sendTelegramMessage(chat, togglePause(chat, reply.action === 'pause'), {
      keyboard: mainKeyboard(),
      html: true,
    });
  }

  /*
   * Отклик на конкретную вакансию.
   *
   * Единственное место, где бот отправляет отклик по прямому указанию.
   * Идёт через applyToVacancy — тот же код, что у планового прогона, поэтому
   * лимиты, паузы, подбор резюме и письмо работают одинаково.
   */
  if (reply.action && typeof reply.action === 'object' && reply.action.kind === 'apply') {
    const user = userByChatId(chat);
    if (!user) return sendTelegramMessage(chat, NOT_LINKED);
    return runApplyFromChat(chat, reply.action.vacancy);
  }

  /*
   * Пометка демо-режима ставится здесь, а не в каждом обработчике команды:
   * это единственная точка, через которую уходят ответы на /статистику,
   * /отклики, /собеседование и остальные. Пропустить её в одном из
   * десяти обработчиков легко и незаметно — здесь не пропустить.
   */
  const outgoing = withModeNotice(reply.text, replyingUser?.mode);
  return sendTelegramMessage(chat, outgoing, { keyboard: reply.keyboard, html: true });
}

/**
 * Отправка отклика и ответ в чат.
 *
 * Общая функция для команды и для кнопки: раньше это были два места, и
 * правка одного не доезжала до другого — текст про успех и про отказ
 * расходился.
 *
 * После кнопки сообщение правится на месте, а не отправляется новым: иначе
 * переписка превращалась бы в стопку одинаковых «Готово», и нужный ответ
 * уезжал бы наверх.
 */
async function runApplyFromChat(
  chat: string,
  vacancy: Vacancy,
  replaceMessageId?: number,
): Promise<boolean | null> {
  const user = userByChatId(chat);
  if (!user)
    return sendTelegramMessage(chat, NOT_LINKED, { keyboard: commandKeyboard(), html: true });

  const result = await applyToVacancy(user, vacancy);
  const opts = { keyboard: mainKeyboard(), html: true };

  if (!result.ok) {
    const text = `Не отправил: ${escapeHtml(result.error)}`;
    if (replaceMessageId !== undefined) {
      // Как в успешной ветке: правим на месте, новое шлём только если
      // править нечего. Раньше здесь всегда шли оба — при неуспехе из кнопки
      // человек получал два одинаковых сообщения подряд.
      const changed = await editTelegramMessage(chat, replaceMessageId, text, opts);
      if (changed) return true;
    }
    return sendTelegramMessage(chat, text, opts);
  }

  const text = [
    '<b>Отклик отправлен ✅</b>',
    '',
    `Вакансия: ${escapeHtml(vacancy.title)}`,
    `Компания: ${escapeHtml(vacancy.company)}`,
    result.withLetter
      ? 'Сопроводительное письмо приложено.'
      : 'Без письма — подходящего текста не нашлось.',
  ].join('\n');

  if (replaceMessageId !== undefined) {
    const changed = await editTelegramMessage(chat, replaceMessageId, text, opts);
    if (changed) return true;
  }
  return sendTelegramMessage(chat, text, opts);
}

/**
 * Пауза и возобновление — одна функция для команды и кнопки.
 *
 * Раньше это были два места. Кнопка правила сообщение раньше, чем меняла
 * состояние, и правка возвращала true — обработчик на этом выходил, а пауза
 * не наступала. Кнопка выглядела работающей, а отклики продолжали уходить.
 * Общая функция исключает такой порядок по построению.
 */
function togglePause(chat: string, paused: boolean): string {
  const user = userByChatId(chat);
  if (!user) return NOT_LINKED;

  /*
   * Ограничение площадки не снимается кнопкой «Продолжить».
   *
   * Если бы возобновление просто разрешили, человек нажал бы кнопку, увидел
   * «Отправка возобновлена» и стал ждать откликов, которых не будет:
   * планировщик упрётся в ограничение и промолчит. Сказать правду здесь
   * важнее, чем выполнить нажатие.
   */
  if (!paused) {
    const stopUntil = blockedUntil(user.id);
    if (stopUntil > 0) {
      return [
        '<b>Пока нельзя возобновить</b>',
        '',
        blockedReason(user.id) || 'hh.ru ограничил доступ к аккаунту',
        '',
        'Отклики пойдут сами, как ограничение снимется — отдельно ничего делать не нужно. Снять его можно только на hh.ru: проверьте, нет ли там ограничений или требования подтвердить аккаунт.',
      ].join('\n');
    }
  }

  if (!paused && !isPlanActive(user)) {
    return [
      `Тариф «${planLabel(user)}» истёк — сначала продлите его.`,
      '',
      'Продлить: /dashboard/settings',
    ].join('\n');
  }

  const changed = setPaused(user, paused);
  const queued = db
    .prepare('SELECT COUNT(*) AS c FROM searches WHERE user_id = ? AND active = 1')
    .get(user.id) as { c: number };

  if (!changed) {
    return paused ? 'Автоотклики уже были на паузе.' : 'Отправка уже была включена.';
  }

  if (paused) {
    return [
      '<b>Автоотклики на паузе ⏸</b>',
      '',
      queued.c > 0
        ? `Остановлю отправку сразу. Активных поисков: ${queued.c} — на возобновлении они вернутся в очередь.`
        : 'Активных поисков нет, так что ничего не теряется.',
    ].join('\n');
  }

  return [
    '<b>Отправка возобновлена ✅</b>',
    '',
    queued.c > 0
      ? `Активных поисков: ${queued.c}. Следующий прогон — в ближайшие минуты.`
      : 'Но активных поисков нет: создайте поиск, иначе откликаться не на что.',
  ].join('\n');
}

/** Текст приветственного сообщения для превью (совпадает с /start в боте). */
export function previewGreeting(): string {
  return BOT_MESSAGES[1]?.text ?? HELP;
}
