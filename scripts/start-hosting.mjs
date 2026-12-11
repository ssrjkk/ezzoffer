#!/usr/bin/env node
/**
 * Запуск плоского пакета хостинга (Waifly, Pterodactyl).
 *
 * Отличие от scripts/start-prod.mjs: там раскладка репозитория, и сервер
 * лежит в .next/standalone/server.js. Здесь пакет уже развёрнут — server.js
 * в корне, рядом .next/static, public/ и node_modules. Так устроены все
 * хостинги без Docker: команда запуска — `node scripts/start-hosting.mjs`.
 *
 * Для контейнерной панели по умолчанию слушаем 0.0.0.0. Для Node.js-сайта
 * с адресом, выделенным хостингом, явно задаём APP_HOST (IPv4 или IPv6).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { isIP } from 'node:net';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (!existsSync(path.join(root, 'server.js'))) {
  console.error('В пакете нет server.js — пакет собран неверно');
  process.exit(1);
}

// База рядом с приложением. На хостинге диск один, и положить её в /tmp
// нельзя: там файлы живут до перезапуска, и все аккаунты пропадут.
const dbPath = process.env.EZOFFER_DB_PATH || path.join(root, 'data', 'ezoffer.db');

// Каталог для базы создаём заранее: на хостинге файловая система бывает
// закрыта на создание подкаталогов, и первый же запрос упал бы с ENOENT.
mkdirSync(path.dirname(dbPath), { recursive: true });

/*
 * Порт.
 *
 * Pterodactyl не выдаёт приложению порт 3000: контейнеру назначают свободный
 * порт хоста и передают его в переменной SERVER_PORT. Если слушать 3000, то
 * прокси панели стучится в другой порт и показывает «соединение закрыто» —
 * выглядит как падение приложения, хотя оно работает.
 *
 * Поэтому приоритет: явный PORT из .env → SERVER_PORT от панели → 3000 для
 * локального запуска.
 */
const port = process.env.PORT ?? process.env.SERVER_PORT ?? '3000';
const host = process.env.APP_HOST?.trim() || '0.0.0.0';
if (!isIP(host)) {
  console.error('Укажите в APP_HOST назначенный хостингом IPv4 или IPv6, не публичный домен.');
  process.exit(1);
}
if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
  console.error('Укажите назначенный хостингом PORT (1–65535).');
  process.exit(1);
}

const env = {
  ...process.env,
  NODE_ENV: 'production',
  EZOFFER_DB_PATH: dbPath,
  PORT: port,
  HOSTNAME: host,
};

console.log(`EZOffer: http://${isIP(host) === 6 ? `[${host}]` : host}:${env.PORT}`);
console.log(`База: ${dbPath}`);
if (process.env.SERVER_PORT && !process.env.PORT) {
  console.log(`Порт взят из SERVER_PORT (назначен панелью): ${port}`);
}

const child = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env,
  stdio: 'inherit',
});
let requestedSignal;
child.on('exit', (code, signal) => {
  if (!signal) process.exit(code ?? 1);
  if (signal === requestedSignal) process.exit(0);
  console.error(`Сервер завершился по сигналу ${signal}`);
  process.exit(128 + (constants.signals[signal] ?? 0));
});
// Событие 'error' означает, что дочерний процесс не удалось запустить.
// Ошибки самого сервера (например, занятый порт) идут через 'exit'.
child.on('error', (err) => {
  console.error(`Не удалось запустить сервер: ${err.message}`);
  process.exit(1);
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (child.kill(sig)) requestedSignal = sig;
  });
}
