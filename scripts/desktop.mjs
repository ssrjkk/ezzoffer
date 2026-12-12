#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseEnv } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function localEnv() {
  const env = {};
  for (const name of ['.env', '.env.local']) {
    const file = path.join(root, name);
    if (existsSync(file)) Object.assign(env, parseEnv(readFileSync(file, 'utf8')));
  }
  return { ...env, ...process.env };
}

function assertPortAvailable(port) {
  return new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once('error', reject);
    listener.listen(port, '127.0.0.1', () => {
      listener.close((err) => (err ? reject(err) : resolve()));
    });
  });
}

function startChild(args, env) {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit' });
  const done = new Promise((resolve) => {
    child.once('error', (error) => resolve({ code: 1, error }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, done };
}

const children = [];
let stopping = false;

function stop() {
  if (stopping) return;
  stopping = true;
  for (const { child } of children.slice().reverse()) child.kill('SIGTERM');
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);

async function waitReady(base) {
  const deadline = Date.now() + 90_000;
  while (!stopping && Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/health`, {
        redirect: 'error',
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) {
        const health = await response.json();
        if (health.status === 'ok' && health.db === 'up') return true;
      }
    } catch {
      // Next запускает компиляцию и может сначала не отвечать.
    }
    await sleep(500);
  }
  return false;
}

function openDashboard(url) {
  const browser = process.platform === 'win32'
    ? spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:EZOFFER_DESKTOP_URL',
    ], { env: { ...process.env, EZOFFER_DESKTOP_URL: url }, stdio: 'ignore', windowsHide: true })
    : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore' });
  browser.once('error', () => console.warn(`Откройте кабинет вручную: ${url}`));
  browser.once('exit', (code) => {
    if (code !== 0) console.warn(`Откройте кабинет вручную: ${url}`);
  });
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 22) {
    throw new Error('Нужен Node.js 22 или новее (рекомендуется 24 LTS).');
  }
  const env = localEnv();
  const next = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
  if (!existsSync(next)) throw new Error('В папке EZOffer сначала выполните npm ci.');
  const portValue = env.EZOFFER_LOCAL_PORT || env.PORT || '9999';
  if (!/^\d{1,5}$/.test(portValue) || Number(portValue) < 1024 || Number(portValue) > 65535) {
    throw new Error('EZOFFER_LOCAL_PORT должен быть числом от 1024 до 65535.');
  }

  const port = Number(portValue);
  const base = `http://127.0.0.1:${port}`;
  const site = `http://localhost:${port}`;
  const useBot = env.EZOFFER_LOCAL_BOT === '1';
  if (useBot && (!env.TELEGRAM_BOT_TOKEN?.trim() || !env.TELEGRAM_WEBHOOK_SECRET?.trim())) {
    throw new Error('Для локального бота укажите TELEGRAM_BOT_TOKEN и TELEGRAM_WEBHOOK_SECRET в .env.local. Для запуска без бота уберите EZOFFER_LOCAL_BOT=1.');
  }

  try {
    await assertPortAvailable(port);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    throw new Error(`Порт ${port} уже используется. Не запускайте второй процесс EZOffer. Если порт занят другой программой, задайте EZOFFER_LOCAL_PORT в .env.local.`);
  }
  if (stopping) return;

  const local = {
    ...env,
    NODE_ENV: 'development',
    PORT: String(port),
    SITE_URL: site,
    NEXT_PUBLIC_BASE_PATH: '',
    NEXT_TELEMETRY_DISABLED: '1',
    TRUST_PROXY: '0',
    AUTO_START: '0',
    AUTOAPPLY_DRY_RUN: env.EZOFFER_LOCAL_ALLOW_APPLY === '1' ? env.AUTOAPPLY_DRY_RUN || '0' : '1',
    DEMO_MODE_PLAN: '0',
    EZOFFER_REQUIRE_OWNER_EMAIL: '1',
    // Не дать выключенному боту отправить сообщения из планировщика с унаследованным токеном.
    TELEGRAM_BOT_TOKEN: useBot ? env.TELEGRAM_BOT_TOKEN : '',
    TELEGRAM_WEBHOOK_SECRET: useBot ? env.TELEGRAM_WEBHOOK_SECRET : '',
  };

  const server = startChild([next, 'dev', '--hostname', '127.0.0.1', '--port', String(port)], local);
  children.push(server);
  const ready = await Promise.race([
    waitReady(base),
    server.done.then(() => false),
  ]);
  if (!ready) {
    if (stopping) return;
    throw new Error('EZOffer не прошёл проверку сервера и базы данных. Посмотрите сообщения выше.');
  }
  if (stopping) return;

  if (useBot) {
    const bot = startChild([path.join(root, 'scripts', 'bot-poll.mjs')], {
      ...local,
      EZOFFER_TELEGRAM_POLL_URL: base,
    });
    children.push(bot);
    void bot.done.then(({ code }) => {
      if (!stopping) console.warn(`Опрос Telegram остановился (код ${code ?? '—'}). Кабинет остаётся доступен.`);
    });
    console.log('Запускаю опрос Telegram. Успешный вход бота появится в этом окне.');
  } else {
    console.log('Telegram не запущен: чтобы включить его, задайте EZOFFER_LOCAL_BOT=1.');
  }

  const dashboard = `${site}/dashboard`;
  console.log(`Кабинет EZOffer: ${dashboard}`);
  console.log('Не закрывайте окно, пока EZOffer нужен. Ctrl+C останавливает сервер и бота.');
  if (process.argv.includes('--open')) openDashboard(dashboard);
  const result = await server.done;
  if (!stopping) throw result.error ?? new Error(`Сервер EZOffer завершился (код ${result.code ?? '—'}).`);
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  stop();
  await Promise.all(children.map(({ done }) => done));
}
