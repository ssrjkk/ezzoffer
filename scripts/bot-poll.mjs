#!/usr/bin/env node
/**
 * Локальный опрос Telegram вместо вебхука.
 *
 * Telegram не достучится до localhost:3000, поэтому вместо setWebhook скрипт
 * крутит long-polling getUpdates и перекладывает каждый апдейт в тот же
 * /api/telegram/webhook, что и прод. Разбор идёт тем же кодом (inbox +
 * processInbox в тике планировщика) — локальный бот ведёт себя как продовый.
 *
 * Использование: TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... node scripts/bot-poll.mjs
 * Остановка: Ctrl+C (снимает offset, дубликатов не будет — inbox держит PK).
 */

import { existsSync, readFileSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Минимальный парсер .env (без зависимостей) — тот же, что в start-prod.mjs.
 *
 * npm не подставляет .env сам (это делает `next dev`), а голый node читает
 * только process.env. Без этого поллер брал TELEGRAM_BOT_TOKEN из системного
 * окружения — а там может лежать протухший токен от другого бота, и getMe
 * отвечает 401, хотя .env в корне валиден. Явно заданные переменные важнее.
 */
function loadDotEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadDotEnv(path.join(root, '.env'));
loadDotEnv(path.join(root, '.env.local'));

const TOKEN = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
const SECRET = (process.env.TELEGRAM_WEBHOOK_SECRET ?? '').trim();
let base;
try {
  base = new URL(process.env.EZOFFER_TELEGRAM_POLL_URL || process.env.SITE_URL || 'http://localhost:9999');
  if (!['http:', 'https:'].includes(base.protocol)
      || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
      || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('Not a loopback origin');
  }
} catch {
  console.error('SITE_URL должен указывать на локальный адрес без пути, например https://localhost:9999.');
  process.exit(1);
}
const BASE = base.origin;
const POLL_TIMEOUT_SEC = 30;

if (!TOKEN || !SECRET) {
  console.error('Для локального бота нужны TELEGRAM_BOT_TOKEN и TELEGRAM_WEBHOOK_SECRET.');
  process.exit(1);
}

/*
 * Одиночество поллера: два getUpdates-консьюмера на одном боте делят
 * обновления между собой, и каждый видит только часть переписки.
 * Дедуп по tg_inbox спасает от двойной обработки, но не от пропусков:
 * апдейт, отданный второму процессу, первым уже не получить.
 *
 * Pidfile с проверкой живости: stale-файл от упавшего процесса не блокирует
 * новый запуск (kill с сигналом 0 только проверяет существование).
 */
const PID_FILE = path.join(root, 'data', '.bot-poll.pid');
try {
  const old = Number(readFileSync(PID_FILE, 'utf8').trim());
  let alive = Number.isInteger(old) && old > 0;
  if (alive) {
    try {
      process.kill(old, 0);
    } catch {
      alive = false;
    }
  }
  if (alive) {
    console.error(`Поллер уже работает (PID ${old}). Второй экземпляр делит обновления и теряет их.`);
    process.exit(1);
  }
} catch {
  // Файла нет или не читается — занимаем место.
}
mkdirSync(path.dirname(PID_FILE), { recursive: true });
writeFileSync(PID_FILE, String(process.pid));
const releasePidFile = () => {
  try {
    if (readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) {
      unlinkSync(PID_FILE);
    }
  } catch {
    // Уже убран или чужой — не трогаем.
  }
};
process.on('exit', releasePidFile);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    releasePidFile();
    process.exit(0);
  });
}

const api = (method, body) =>
  fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout((POLL_TIMEOUT_SEC + 10) * 1000),
    redirect: 'error',
  }).then((r) => r.json());

async function main() {
  const me = await api('getMe');
  if (me?.ok !== true || !me.result?.username) {
    throw new Error('Не удалось подтвердить токен Telegram.');
  }
  const webhook = await api('getWebhookInfo');
  if (webhook?.ok !== true || typeof webhook.result?.url !== 'string') {
    throw new Error('Не удалось проверить вебхук Telegram; локальный опрос не запущен.');
  }
  // Never disable or replace another deployment's webhook.
  if (webhook.result.url !== '') {
    throw new Error('У бота уже есть вебхук. Используйте отдельного бота для локального запуска.');
  }
  console.log(`Бот: @${me.result.username}`);
  console.log(`Опрос запущен, апдейты уходят на ${BASE}/api/telegram/webhook`);

  let offset = 0;
  for (;;) {
    let data;
    try {
      data = await api('getUpdates', { offset, timeout: POLL_TIMEOUT_SEC, allowed_updates: ['message', 'callback_query'] });
    } catch (err) {
      console.error('getUpdates: ошибка связи; повтор через 5 секунд.');
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    if (data?.error_code === 409) {
      throw new Error('Telegram сообщает о другом экземпляре бота или активном вебхуке; опрос остановлен.');
    }
    if (data?.ok !== true || !Array.isArray(data.result)) {
      console.error('Telegram не вернул обновления; повтор через 5 секунд.');
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    for (const update of data.result ?? []) {
      /*
       * Offset двигается только после успешной доставки в очередь.
       *
       * Раньше offset = max+1 ставился ДО fetch на вебхук: падение сети между
       * ними означало, что Telegram апдейт больше не отдаст (offset ушёл), а в
       * tg_inbox его нет — сообщение терялось молча. Дубликат при повторе не
       * страшен: вебхук складывает по первичному ключу (INSERT OR IGNORE).
       */
      try {
        const res = await fetch(`${BASE}/api/telegram/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Telegram-Bot-Api-Secret-Token': SECRET,
          },
          body: JSON.stringify(update),
          signal: AbortSignal.timeout(15_000),
          redirect: 'error',
        });
        console.log(`update ${update.update_id} -> ${res.status}`);
        if (!res.ok) {
          console.error(`доставка update ${update.update_id} отклонена: HTTP ${res.status}`);
          break;
        }
      } catch (err) {
        console.error(`доставка update ${update.update_id} не удалась:`, err instanceof Error ? err.message : err);
        break;
      }
      offset = Math.max(offset, (update.update_id ?? 0) + 1);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'Локальный опрос остановлен.');
  process.exit(1);
});
