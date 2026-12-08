import type Database from 'better-sqlite3';

/**
 * Колонка «уведомление о состоянии отклика отправлено».
 *
 * Синхронизация с hh идёт по расписанию и видит одно и то же состояние, пока
 * человек не откроет отклик. Без отметки приглашение на собеседование
 * приходило бы в Telegram снова и снова — и перестать открывать бота было бы
 * правильным решением.
 *
 * Отдельная миграция, а не добавление в общий список: ALTER TABLE ADD COLUMN
 * достаточно, но объявлено явно, чтобы поле не потерялось при пересборке
 * таблицы из migrateApplicationsResumeId — там список колонок задан явно.
 */
export function addNotifiedAtColumn(instance: Pick<Database.Database, 'exec' | 'prepare'>): void {
  const row = instance.prepare('PRAGMA table_info(applications)').all() as {
    name: string;
  }[];
  if (row.some((c) => c.name === 'notified_at')) return;
  instance.exec('ALTER TABLE applications ADD COLUMN notified_at INTEGER');
}

/**
 * Колонка заявки на отправку уведомления (claim).
 *
 * См. комментарий у колонки в db.ts: notified_at — «отправлено», claim —
 * «взято в работу». Без отдельной колонки зависший claim (kill -9 между
 * заявкой и отправкой) неотличим от отправленного — и приглашение терялось
 * молча навсегда.
 */
export function addNotifiedClaimColumn(
  instance: Pick<Database.Database, 'exec' | 'prepare'>,
): void {
  const row = instance.prepare('PRAGMA table_info(applications)').all() as {
    name: string;
  }[];
  if (row.some((c) => c.name === 'notified_claim_at')) return;
  instance.exec('ALTER TABLE applications ADD COLUMN notified_claim_at INTEGER');
}

/**
 * Колонка происхождения отклика (Фаза 1: правда о происхождении).
 *
 * real — отправлен через API площадки; user — человек зафиксировал вручную
 * (кнопка «На сайте» / «По email»); simulated — демо-симуляция; ai —
 * сгенерировано моделью. Дефолт 'user': забытый INSERT нигде не соврёт про
 * внешнюю отправку. Backfill: строки по hh-вакансиям помечаются 'real',
 * остальные остаются 'user'. Явные значения backfill не трогает, поэтому
 * повторный запуск ничего не меняет.
 *
 * Отдельная миграция, а не правка CREATE TABLE: старые базы уже живут у
 * людей, и им колонка тоже нужна.
 */
export function migrateApplicationsOrigin(
  instance: Pick<Database.Database, 'exec' | 'prepare'>,
): void {
  const cols = instance.prepare('PRAGMA table_info(applications)').all() as {
    name: string;
  }[];
  if (!cols.some((c) => c.name === 'origin')) {
    instance.exec(
      "ALTER TABLE applications ADD COLUMN origin TEXT NOT NULL DEFAULT 'user' " +
        "CHECK (origin IN ('real','simulated','user','ai'))",
    );
  }
  /*
   * Все нынешние писатели без origin — это реальный код отправки через hh
   * (симуляции в коде нет: sim.ts не существует, планировщик шлёт только
   * через hhProvider.apply). Поэтому строки по hh-вакансиям — 'real'.
   *
   * Backfill — ОДИН раз, а не на каждом старте. Раньше UPDATE шёл безусловно
   * и перезаписывал явное origin='user', которое человек выставил позже
   * (кнопка «На сайте» по hh-вакансии): каждый рестарт молча «исправлял»
   * осознанный выбор человека. Флаг в meta гарантирует однократность.
   *
   * Таблицы meta может не быть в урезанных тестовых базах — тогда работаем
   * без флага, как раньше: тесты вызывают миграцию напрямую и проверяют сам
   * backfill, а не его однократность.
   */
  const hasMeta = instance
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get();
  if (hasMeta) {
    const done = instance
      .prepare("SELECT value FROM meta WHERE key = 'origin_backfill_done'")
      .get() as { value: string } | undefined;
    if (done) return;
  }
  instance.exec(`
    UPDATE applications SET origin = 'real'
    WHERE origin = 'user' AND job_slug IN (SELECT slug FROM vacancies WHERE source = 'hh')
  `);
  if (hasMeta) {
    instance.exec(
      "INSERT OR IGNORE INTO meta (key, value) VALUES ('origin_backfill_done', '1')",
    );
  }
}
/**
 * Режим пользователя demo|live (Фаза 1: правда о происхождении).
 *
 * live означает «hh подключён и человек явно согласился на реальные
 * автоотклики». Дефолт demo: никто не становится «живым» молча, миграцией
 * в том числе. Backfill не нужен — безопасное значение и есть дефолт.
 */
export function migrateUserMode(instance: Pick<Database.Database, 'exec' | 'prepare'>): void {
  const cols = instance.prepare('PRAGMA table_info(users)').all() as {
    name: string;
  }[];
  if (cols.some((c) => c.name === 'mode')) return;
  instance.exec(
    "ALTER TABLE users ADD COLUMN mode TEXT NOT NULL DEFAULT 'demo' " +
      "CHECK (mode IN ('demo','live'))",
  );
}

/**
 * Роль создателя.
 *
 * `owner` отделён от тарифа намеренно: права выдаёт платёж, и они заканчиваются
 * (истекают, гасятся возвратом через syncUserPlan). Доступ создателя — не льгота
 * за деньги, а свойство владения сервисом, поэтому он живёт в своей колонке и не
 * участвует в пересчёте витрины users.plan.
 *
 * CHECK, как у mode: мусорная роль не должна превращаться в «почти owner».
 * Отдельная миграция, а не правка CREATE TABLE: старые базы у людей живут.
 */
export function migrateUserRole(instance: Pick<Database.Database, 'exec' | 'prepare'>): void {
  const cols = instance.prepare('PRAGMA table_info(users)').all() as { name: string }[];
  if (cols.some((c) => c.name === 'role')) return;
  instance.exec(
    "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' " +
      "CHECK (role IN ('user','owner'))",
  );
}

/**
 * Группировка A/B-вариантов одного резюме (Фаза 7).
 *
 * `variant_group` — идентификатор группы вариантов; NULL у обычного резюме,
 * которое никто не вариантировал. `variant_label` — метка внутри группы (A, B,
 * C): она и есть то, что человек видит и что потом сравнивает.
 *
 * Отдельные колонки, а не JSON: по variant_group нужен SELECT с группировкой,
 * а по applications.resume_id — JOIN. JSON здесь означил бы разбор внутри SQLite
 * на каждом сравнении.
 *
 * NULL, а не '' и не 0: «это резюме не вариант» и «группа ещё не назначена» —
 * разные вещи, и пустая строка слила бы их.
 *
 * Отдельная функция, а не правка CREATE TABLE: старые базы у людей живут.
 */
export function migrateResumeVariants(instance: Pick<Database.Database, 'exec' | 'prepare'>): void {
  const cols = instance.prepare('PRAGMA table_info(resumes)').all() as {
    name: string;
  }[];
  if (!cols.some((c) => c.name === 'variant_group')) {
    instance.exec('ALTER TABLE resumes ADD COLUMN variant_group TEXT');
  }
  if (!cols.some((c) => c.name === 'variant_label')) {
    instance.exec('ALTER TABLE resumes ADD COLUMN variant_label TEXT');
  }
}

/**
 * Оплата: платежи и выданные права.
 *
 * Две таблицы, а не одна, потому что это разные вещи. `payments` — журнал
 * пришедших подтверждений, он пополняется и никогда не переписывается, и по
 * нему работает идемпотентность (одна и та же external_id — один платёж).
 * `entitlements` — что человек имеет прямо сейчас; срок там nullable, потому
 * что постоянный тариф («навсегда, пока в бете») срока не имеет вовсе.
 *
 * Отдельная функция: старые базы у людей живут, а платежей в них не бывало.
 */
export function migratePayments(instance: Pick<Database.Database, 'exec' | 'prepare'>): void {
  const tables = instance.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
    name: string;
  }[];
  const has = (t: string) => tables.some((r) => r.name === t);

  if (!has('payments')) {
    instance.exec(`
      CREATE TABLE payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        external_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        amount_rub INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        UNIQUE (provider, external_id)
      )
    `);
  } else {
    /*
     * Идемпотентность — по паре (провайдер, внешний id), а не по голому id.
     *
     * Первая версия схемы держала UNIQUE(external_id) глобально, а формат
     * paymentId задаёт внешняя сторона: два разных способа оплаты вправе
     * выдать одинаковый номер. Тогда второй легитимный платёж отклонялся как
     * «уже записан», и человек оставался без тарифа за свои деньги.
     *
     * Пересборка с переносом данных: id сохраняются, поэтому
     * entitlements.source_payment_id продолжает указывать куда надо.
     *
     * Проверка идёт по составу индексов, а не по их SQL. У UNIQUE-ограничения
     * внутри CREATE TABLE SQLite создаёт автоиндекс с sql = NULL в
     * sqlite_master, поэтому поиск «provider + external_id» по тексту SQL
     * никогда не находил уже правильную схему — и таблица пересобиралась при
     * каждом запуске. pragma_index_list/index_info описывает и автоиндексы.
     */
    const indexes = instance
      .prepare("SELECT name, \"unique\" AS is_unique FROM pragma_index_list('payments')")
      .all() as { name: string; is_unique: number }[];
    const scoped = indexes.some((idx) => {
      if (!idx.is_unique) return false;
      const cols = instance
        .prepare('SELECT name FROM pragma_index_info(?)')
        .all(idx.name) as { name: string }[];
      return (
        cols.length === 2 &&
        cols.some((c) => c.name === 'provider') &&
        cols.some((c) => c.name === 'external_id')
      );
    });
    if (!scoped) {
      instance.exec('PRAGMA foreign_keys = OFF');
      // SAVEPOINT, не BEGIN: createDatabase зовёт миграцию под внешней транзакцией.
      instance.exec('SAVEPOINT payments_unique');
      try {
        instance.exec(`
          CREATE TABLE payments_migrated (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL REFERENCES users(id),
            external_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            plan_id TEXT NOT NULL,
            amount_rub INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            UNIQUE (provider, external_id)
          );
        `);
        instance.exec(`
          INSERT INTO payments_migrated (id, user_id, external_id, provider, plan_id, amount_rub, created_at)
          SELECT id, user_id, external_id, provider, plan_id, amount_rub, created_at FROM payments;
        `);
        instance.exec('DROP TABLE payments');
        instance.exec('ALTER TABLE payments_migrated RENAME TO payments');
        instance.exec('RELEASE SAVEPOINT payments_unique');
      } catch (err) {
        instance.exec('ROLLBACK TO SAVEPOINT payments_unique');
        instance.exec('RELEASE SAVEPOINT payments_unique');
        throw err;
      } finally {
        instance.exec('PRAGMA foreign_keys = ON');
      }
    }
  }

  if (!has('entitlements')) {
    instance.exec(`
      CREATE TABLE entitlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        plan_id TEXT NOT NULL,
        source_payment_id INTEGER REFERENCES payments(id),
        expires_at INTEGER,
        created_at INTEGER NOT NULL
      )
    `);
    instance.exec(
      'CREATE INDEX IF NOT EXISTS ix_entitlements_user ON entitlements(user_id, expires_at)',
    );
  }

  /*
   * Возвраты, пришедшие раньше оплаты.
   *
   * Провайдер вправе доставить refund до paid (ретраи, перестановка). Раньше
   * такой возврат отбрасывался молча, а пришедший позже paid выдавал тариф —
   * деньги возвращены, права действуют. Теперь ранний возврат ждёт свою оплату
   * в pending_refunds, и grant гасит права сразу при выдаче.
   */
  instance.exec(`
    CREATE TABLE IF NOT EXISTS pending_refunds (
      provider TEXT NOT NULL,
      external_id TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      plan_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (provider, external_id)
    )
  `);
}

/**
 * Привязанные внешние аккаунты.
 *
 * UNIQUE (provider, provider_id) — не из паранойи, а из необходимости: без
 * него повторный возврат от провайдера создал бы человеку две привязки, и
 * «отвязать» потом стало бы невозможно понять, какую именно удалять.
 *
 * provider_id, а не email: адрес у человека меняется, идентификатор в
 * системе провайдера — нет. Привязка должна переживать смену почты.
 */
export function migrateOauthAccounts(instance: Pick<Database.Database, 'exec' | 'prepare'>): void {
  const tables = instance.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
    name: string;
  }[];
  if (tables.some((r) => r.name === 'oauth_accounts')) return;
  instance.exec(`
    CREATE TABLE oauth_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      provider TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      email TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (provider, provider_id)
    )
  `);
}

/**
 * Сессии: created_at и хеш токена (Фаза 1, добивка).
 *
 * 1. created_at — абсолютный потолок жизни (90 дней). Ротация продлевала
 *    expires_at на каждом запросе, и цепочка сессий жила бесконечно.
 *    Backfill: expires_at − 30 дней (столько живёт сессия).
 *
 * 2. Токены хранятся хешем sha256, а не открытым текстом: копия файла БД
 *    больше не даёт готовых сессий. Миграция одноразовая (флаг в meta):
 *    существующие значения хешируются на месте, новые пишутся хешем сразу
 *    из createSession. Повторное хеширование хеша убило бы все сессии,
 *    поэтому без флага — никак.
 */
export function migrateSessionsSecurity(
  instance: Pick<Database.Database, 'exec' | 'prepare'>,
): void {
  const cols = instance.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'created_at')) {
    instance.exec('ALTER TABLE sessions ADD COLUMN created_at INTEGER');
  }
  instance.exec(
    'UPDATE sessions SET created_at = expires_at - 2592000000 WHERE created_at IS NULL',
  );

  const hasMeta = instance
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get();
  if (hasMeta) {
    const done = instance
      .prepare("SELECT value FROM meta WHERE key = 'sessions_hashed'")
      .get() as { value: string } | undefined;
    if (done) return;
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  const rows = instance.prepare('SELECT token FROM sessions').all() as { token: string }[];
  // SAVEPOINT, не BEGIN: createDatabase зовёт миграцию под внешней транзакцией.
  instance.exec('SAVEPOINT sessions_hash');
  try {
    const upd = instance.prepare('UPDATE sessions SET token = ? WHERE token = ?');
    for (const r of rows) {
      upd.run(createHash('sha256').update(r.token).digest('hex'), r.token);
    }
    instance.exec('RELEASE SAVEPOINT sessions_hash');
  } catch (err) {
    instance.exec('ROLLBACK TO SAVEPOINT sessions_hash');
    instance.exec('RELEASE SAVEPOINT sessions_hash');
    throw err;
  }
  if (hasMeta) {
    instance.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('sessions_hashed', '1')");
  }
}

/**
 * Очередь входящих апдейтов Telegram.
 *
 * Заменяет сразу два механизма: таблицу tg_updates (только отметки без тел,
 * обработка всё равно шла в запросе) и in-memory Set с копией в meta
 * (`tg:seen-updates`). Арбитр один — первичный ключ tg_inbox.
 */
export function migrateTelegramInbox(
  instance: Pick<Database.Database, 'exec' | 'prepare'>,
): void {
  instance.exec(`
    CREATE TABLE IF NOT EXISTS tg_inbox (
      update_id INTEGER PRIMARY KEY,
      body TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      claimed_at INTEGER,
      done_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0
    )
  `);
  instance.exec(
    'CREATE INDEX IF NOT EXISTS idx_tg_inbox_pending ON tg_inbox(done_at, claimed_at)',
  );
  // Наследие заменённых механизмов: метки без тел и meta-список больше
  // не читаются никем. Таблица дропается, ключ чистится.
  const tables = instance.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
    name: string;
  }[];
  if (tables.some((r) => r.name === 'tg_updates')) {
    instance.exec('DROP TABLE tg_updates');
  }
  try {
    instance.exec("DELETE FROM meta WHERE key = 'tg:seen-updates'");
  } catch {
    // Таблицы meta может не быть в урезанных тестовых БД.
  }
}

/**
 * Дедупликация живых откликов перед включением ux_applications_once.
 *
 * Старые базы могли накопить два живых отклика на одну вакансию (гонка
 * «SELECT → сеть → INSERT» без уникального ограничения). CREATE UNIQUE INDEX
 * на таких данных уронил бы старт приложения. Поэтому сначала поздние дубли
 * помечаются отозванными: самая ранняя строка остаётся живой, остальные
 * уходят из-под уникальности, но не удаляются — история не переписывается.
 */
export function dedupeApplications(
  instance: Pick<Database.Database, 'exec' | 'prepare'>,
): void {
  instance.exec(`
    UPDATE applications SET withdrawn = 1 WHERE id IN (
      SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (
          PARTITION BY user_id, job_slug ORDER BY sent_at ASC, id ASC
        ) AS rn
        FROM applications WHERE withdrawn = 0
      ) WHERE rn > 1
    )
  `);
}

/**
 * Просмотр, подразумеваемый ответом.
 *
 * Ответ HR (приглашение, отказ) невозможен без того, чтобы отклик увидели.
 * hh-sync писал responded_at всегда, а viewed_at — только по флагу `reviewed`,
 * которого в переписке может не быть. На таких строках responded > viewed, и
 * «Ответы HR» в статистике (responded/viewed) превышали 100%.
 *
 * Синхронизация теперь проставляет оба поля, но уже накопленные базы нужно
 * выровнять один раз при старте. Идемпотентно: после первого прохода строк с
 * responded_at и пустым viewed_at не остаётся, повторный UPDATE меняет ноль.
 */
export function backfillViewedAtForResponded(
  instance: Pick<Database.Database, 'prepare'>,
): void {
  instance
    .prepare(
      'UPDATE applications SET viewed_at = responded_at ' +
        'WHERE responded_at IS NOT NULL AND viewed_at IS NULL',
    )
    .run();
}

/**
 * Перешифровка токенов hh на диске (Фаза 1, риск бэкапа).
 *
 * До этого access- и refresh-токены лежали открытым текстом, и копия файла
 * базы давала возможность отправлять отклики от чужого имени. Здесь они
 * переводятся в AES-256-GCM ключом из EZOFFER_TOKEN_KEY.
 *
 * ИДЕМПОТЕНТНОСТЬ — главное требование. Миграция идёт только вперёд и должна
 * быть безопасна при повторном запуске, потому что вызывается на каждом
 * старте. Повторно шифровать уже зашифрованное нельзя: это испортило бы
 * значение без возможности восстановления. Поэтому пропускается всё, что уже
 * помечено префиксом версии.
 *
 * БЕЗ КЛЮЧЯ миграция ничего не делает и ничего не портит. Это осознанно:
 * ключ ставится на сервере позже, и требование ключа при локальной разработке
 * или первом запуске сделало бы приложение неработоспособным. Открытые
 * значения при этом остаются открытыми — и это видно через
 * encryptionEnabled().
 *
 * Значения читаются как есть и перешифровываются в одной транзакции: на
 * середине процесса, если процесс умрёт, не будет половины переведённых и
 * половины нет.
 */
export function migrateSecretColumns(instance: Pick<Database.Database, 'exec' | 'prepare'>): void {
  // Ключ нужен ИСКЛЮЧИТЕЛЬНО для миграции, поэтому импортируем здесь: без
  // ключа модуль secrets работает как обычно, просто ничего не шифрует.
  const { encryptSecret, encryptionEnabled } = requireSecrets();
  if (!encryptionEnabled()) return;

  const cols = instance.prepare('PRAGMA table_info(users)').all() as { name: string }[];
  const has = (n: string) => cols.some((c) => c.name === n);
  if (!has('hh_token') && !has('hh_refresh_token')) return;

  const fields = ['hh_token', 'hh_refresh_token'].filter(has);
  const rows = instance.prepare(`SELECT id, ${fields.join(', ')} FROM users`).all() as Record<
    string,
    string | number | null
  >[];

  // SAVEPOINT, не BEGIN: createDatabase зовёт миграцию под внешней транзакцией.
  instance.exec('SAVEPOINT secrets_encrypt');
  try {
    for (const row of rows) {
      const sets: string[] = [];
      const values: unknown[] = [];
      for (const field of fields) {
        const current = row[field];
        if (typeof current !== 'string' || current === '') continue;
        if (current.startsWith('v1:')) continue; // уже зашифровано
        sets.push(`${field} = ?`);
        values.push(encryptSecret(current));
      }
      if (sets.length === 0) continue;
      values.push(row.id);
      instance.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    }
    instance.exec('RELEASE SAVEPOINT secrets_encrypt');
  } catch (error) {
    instance.exec('ROLLBACK TO SAVEPOINT secrets_encrypt');
    instance.exec('RELEASE SAVEPOINT secrets_encrypt');
    throw new Error(`Не удалось зашифровать токены: ${(error as Error).message}`);
  }
}

/** Ленивый доступ к secrets: избегаем циклической зависимости модулей. */
function requireSecrets(): typeof import('./secrets') {
  return secretsModule ?? (secretsModule = loadSecrets());
}
let secretsModule: typeof import('./secrets') | null = null;
function loadSecrets(): typeof import('./secrets') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('./secrets') as typeof import('./secrets');
}

/**
 * Пересборка applications со сменой типа resume_id: INTEGER → TEXT.
 *
 * В колонке лежит идентификатор резюме на hh, то есть строка, — именно она
 * уходит в POST /negotiations. Но колонка была объявлена INTEGER, и SQLite
 * приводил числовой hh-id к числу: «7» превращалась в 7. Дальше сравнение
 * `resumes.hh_id = 7` не находило строку «7» — типы не расходятся, а просто не
 * равны, и поиск резюме к отклику молча возвращал пусто. Подготовка к
 * собеседованию собиралась по случайному резюме, и никто об этом не узнавал.
 *
 * Смена типа требует пересборки таблицы — ALTER COLUMN в SQLite нет. Данные
 * переносятся с CAST, чтобы уже испорченные значения стали текстом и снова
 * находились. Проверка идёт по объявленному типу, поэтому миграция
 * одноразовая, а не на каждом запуске.
 *
 * Отдельный модуль, а не функция в db.ts, по двум причинам. Первая: db.ts при
 * импорте открывает файл базы, и тест, который хочет прогнать миграцию на
 * своей базе, вынужден был бы импортировать побочный эффект — ровно та ошибка,
 * из-за которой один из тестов писал в рабочую базу. Вторая: пересоздание
 * таблицы с копированием всех откликов пользователей должно проверяться
 * отдельно от всего остального.
 */
export function migrateApplicationsResumeId(
  instance: Pick<Database.Database, 'exec' | 'prepare'>,
): void {
  const row = instance.prepare('PRAGMA table_info(applications)').all() as {
    name: string;
    type: string;
  }[];
  const resumeCol = row.find((c) => c.name === 'resume_id');
  // Уже TEXT — миграция уже проходила (или база создана с нуля).
  if (!resumeCol || resumeCol.type.toUpperCase() !== 'INTEGER') return;
  /*
   * origin переживает пересборку. Источник может её не иметь (старая база,
   * прямой вызов без migrateApplicationsOrigin) — тогда строки получают
   * безопасный дефолт 'user', а backfill по источнику доберёт 'real' позже.
   */
  const hasOrigin = row.some((c) => c.name === 'origin');
  const originSelect = hasOrigin ? 'origin' : "'user'";
  /*
   * Старые базы могли не проходить addNotifiedClaimColumn (порядок миграций
   * или прямой вызов): отсутствующую колонку выбираем как NULL, а не падаем
   * с «no such column». Тот же приём, что с origin выше.
   */
  const hasClaim = row.some((c) => c.name === 'notified_claim_at');
  const claimSelect = hasClaim ? 'notified_claim_at' : 'NULL';

  instance.exec('PRAGMA foreign_keys = OFF');
  // SAVEPOINT, не BEGIN: createDatabase зовёт миграцию под внешней транзакцией.
  instance.exec('SAVEPOINT applications_resume_id');
  try {
    instance.exec(`
      CREATE TABLE applications_migrated (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        job_slug TEXT NOT NULL,
        search_id INTEGER,
        resume_id TEXT,
        letter_id INTEGER,
        status TEXT NOT NULL DEFAULT 'sent',
        origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('real','simulated','user','ai')),
        response TEXT NOT NULL DEFAULT '',
        response_note TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        external_url TEXT,
        sent_at INTEGER NOT NULL,
        viewed_at INTEGER,
        responded_at INTEGER,
        withdrawn INTEGER NOT NULL DEFAULT 0,
        notified_at INTEGER,
        notified_claim_at INTEGER
      );
    `);
    /*
     * CAST выражен явно, хотя аффинность TEXT дала бы тот же результат.
     * Смысл в читаемости: видно, что тип меняется намеренно, а не «случайно».
     *
     * Чего CAST не делает — не восстанавливает потерянное. Если hh-id выглядел
     * как «007», INTEGER-аффинность превратила его в 7, и информация о нулях
     * исчезла безвозвратно. Такие значения придётся привязать заново
     * импортом из hh; автоматически их не восстановить.
     */
    instance.exec(`
      INSERT INTO applications_migrated
        (id, user_id, job_slug, search_id, resume_id, letter_id, status, origin, response,
         response_note, message, external_url, sent_at, viewed_at, responded_at, withdrawn, notified_at, notified_claim_at)
      SELECT
        id, user_id, job_slug, search_id, CAST(resume_id AS TEXT), letter_id, status, ${originSelect}, response,
        response_note, message, external_url, sent_at, viewed_at, responded_at, withdrawn, notified_at, ${claimSelect}
      FROM applications;
    `);
    instance.exec('DROP TABLE applications');
    instance.exec('ALTER TABLE applications_migrated RENAME TO applications');
    /*
     * Гонка «SELECT → сеть → INSERT» без уникального ограничения могла оставить
     * дубли живых откликов. Перед CREATE UNIQUE INDEX гасим поздние дубли —
     * иначе создание индекса уронит старт. Самая ранняя строка остаётся живой,
     * остальные помечаются отозванными (история не удаляется).
     */
    instance.exec(`
      UPDATE applications SET withdrawn = 1 WHERE id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY user_id, job_slug ORDER BY sent_at ASC, id ASC
          ) AS rn
          FROM applications WHERE withdrawn = 0
        ) WHERE rn > 1
      )
    `);
    /*
     * AUTOINCREMENT и перенос id.
     *
     * `sqlite_sequence` при пересборке сохраняется: SQLite пересчитывает его по
     * максимальному перенесённому id. Новые отклики продолжают нумерацию, а не
     * начинают с единицы и не падают на занятом первичном ключе.
     */
    /*
     * Индексы не переживают пересоздание таблицы. Без них выборка откликов
     * пользователя сканирует таблицу целиком — на реальных объёмах кабинет
     * открывается заметно медленнее, и ни одна ошибка не возникает.
     */
    instance.exec('CREATE INDEX IF NOT EXISTS idx_applications_user ON applications(user_id)');
    instance.exec('CREATE INDEX IF NOT EXISTS idx_applications_job ON applications(job_slug)');
    instance.exec(
      'CREATE INDEX IF NOT EXISTS idx_applications_user_sent ON applications(user_id, sent_at)',
    );
    instance.exec(
      'CREATE INDEX IF NOT EXISTS idx_applications_user_job ON applications(user_id, job_slug)',
    );
    // Частичная уникальность «один живой отклик на вакансию» тоже не переживает
    // пересоздание таблицы — восстанавливаем вместе с остальными индексами.
    // Дубли к этому моменту уже погашены dedupeApplications, CREATE не упадёт.
    instance.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS ux_applications_once ' +
        'ON applications(user_id, job_slug) WHERE withdrawn = 0',
    );
    instance.exec('RELEASE SAVEPOINT applications_resume_id');
  } catch (err) {
    instance.exec('ROLLBACK TO SAVEPOINT applications_resume_id');
    instance.exec('RELEASE SAVEPOINT applications_resume_id');
    throw err;
  } finally {
    instance.exec('PRAGMA foreign_keys = ON');
  }
}
