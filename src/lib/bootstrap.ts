import { logError, logInfo } from './logger';
import { envNum } from './env';
import { encryptionEnabled } from './secrets';
import { purgeExpiredAuthRows } from './auth';

/**
 * Node-часть bootstrap.
 *
 * Отдельный модуль нужен из-за того, как Turbopack собирает Edge-бандл: он
 * анализирует тело instrumentation.ts СТАТИЧЕСКИ, независимо от проверки
 * `process.env.NEXT_RUNTIME`. Из-за этого `process.on(...)` и `setInterval`
 * прямо в instrumentation давали предупреждение
 * "A Node.js API is used (process.on) which is not supported in the Edge
 * Runtime" — рантайм-код не запускался в Edge, но анализатор всё равно его
 * видел.
 *
 * Здесь этот код живёт и подключается из instrumentation.ts динамическим
 * import() уже ПОСЛЕ проверки рантайма. Edge-бандл до сюда не доходит,
 * а Turbopack корректно собирает модуль для Node-части.
 */

let schedulerStarted = false;

/**
 * Выдаёт роль создателя аккаунту из OWNER_EMAIL. Возвращает число изменённых строк.
 *
 * Роль выдаёт конфигурация, а не руки: на сервере, куда нет доступа к БД,
 * OWNER_EMAIL — единственный способ получить вечный доступ. UPDATE идемпотентен
 * (повторный старт ничего не меняет) и не трогает plan: роль и витрина плана
 * независимы, поэтому возврат оплаты доступ создателя не гасит.
 *
 * Роль только выдаётся, но не снимается: молча понизить человека, которого
 * владелец добавил в создатели вручную, опаснее, чем лишняя строка в БД.
 *
 * Требуется подтверждённая почта: сменить email на OWNER_EMAIL может любой, кто
 * знает свой пароль, и без этого условия такой человек получил бы вечный доступ
 * при ближайшем рестарте. Подтверждение приходит на ящик, которого у него нет.
 * Без SMTP флаг не сбрасывается (там и так всё локально), поэтому разработка не
 * ломается.
 */
export async function markOwnerFromEnv(): Promise<number> {
  const ownerEmail = (process.env.OWNER_EMAIL ?? '').trim().toLowerCase();
  if (!ownerEmail) return 0;
  const { db } = await import('./db');
  const res = db
    .prepare(
      "UPDATE users SET role = 'owner' WHERE lower(email) = ? AND role <> 'owner' AND email_verified = 1",
    )
    .run(ownerEmail);
  return res.changes;
}

export async function startNodeRuntime(): Promise<void> {
  process.on('unhandledRejection', (reason) => {
    logError(
      'process:unhandledRejection',
      reason instanceof Error ? reason : new Error(String(reason)),
    );
  });

  // Разовая уборка просроченных сессий и OAuth-состояний на старте: за время
  // простоя база накапливает строки, которые без этого никогда не удаляются.
  try {
    purgeExpiredAuthRows();
  } catch (err) {
    logError('bootstrap:purge', err);
  }

  try {
    const changed = await markOwnerFromEnv();
    if (changed > 0) logInfo('bootstrap:owner', 'почта владельца помечена ролью owner');
  } catch (err) {
    logError('bootstrap:owner', err);
  }

  /*
   * Токены hh без ключа лежат в БД открытым текстом — и в бэкапах тоже.
   * Падать из-за этого нельзя (рабочие базы без ключа должны стартовать),
   * а молчать — значит делать вид, что шифрование включено. Громкий лог
   * на каждом старте продакшена.
   */
  if (process.env.NODE_ENV === 'production' && !encryptionEnabled()) {
    logError(
      'bootstrap:secrets',
      new Error('EZOFFER_TOKEN_KEY не задан: hh-токены хранятся открытым текстом'),
    );
  }

  // envNum, а не Number(process.env.X ?? default): Number("") === 0, и пустая
  // переменная в .env.example полностью отключала бы планировщик.
  const intervalMs = envNum(process.env, 'SCHEDULER_INTERVAL_MS', 5 * 60 * 1000, { min: 60_000 });

  // Защита от двойного запуска: register() зовётся и при старте, и в некоторых
  // dev-сценариях повторно. Два интервала означали бы двойной поток откликов.
  if (schedulerStarted) return;
  schedulerStarted = true;

  if (intervalMs < 60_000) {
    logInfo('scheduler', 'интервал меньше минуты — планировщик не запущен');
    return;
  }

  logInfo('scheduler', `интервал запуска: ${Math.round(intervalMs / 1000)} с`);
  try {
    const { ensureOwnerArmed } = await import('./autoapply-arm');
    const armed = ensureOwnerArmed();
    if (armed) logInfo('bootstrap:autostart', armed);
  } catch (err) {
    logError('bootstrap:autostart', err);
  }
  const tick = async (): Promise<void> => {
    try {
      const { runScheduledJobs } = await import('./scheduler');
      await runScheduledJobs();
    } catch (err) {
      logError('scheduler:schedule', err);
    }
  };
  /*
   * Первый тик — сразу, а не через интервал. Иначе после каждого рестарта
   * входящие команды бота висят без ответа до N минут: человек пишет /start,
   * тишина — и он решает, что «бот не работает». Блокировки фаз защищают от
   * наложения со следующим тиком.
   */
  void tick();
  /*
   * Джиттер интервала вместо метронома: точные 300 секунд между тиками годами
   * напролёт — машинная подпись на уровне расписания. Каждый следующий тик
   * планируется заново со сдвигом ±15%: средний темп тот же, а ровной сетки
   * больше нет. Наложения не добавляет: следующий тик, как и раньше,
   * планируется от старта текущего, фазовые блокировки держат перекрытие.
   */
  const scheduleNext = (): void => {
    const jittered = Math.max(60_000, Math.round(intervalMs * (0.85 + Math.random() * 0.3)));
    const id = setTimeout(() => {
      void tick();
      scheduleNext();
    }, jittered);
    id.unref?.();
  };
  scheduleNext();
}
