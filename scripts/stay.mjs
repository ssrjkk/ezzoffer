#!/usr/bin/env node
/**
 * Сайт и бот без открытого терминала.
 *
 *   npm run stay       — запустить и отпустить
 *   npm run stay:stop  — остановить
 *
 * Закрытие окна больше не гасит процессы. Выключение компьютера — гасит:
 * им негде работать, если машина спит.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'data');
const pidFile = path.join(dir, 'stay.json');
const logFile = path.join(dir, 'stay.log');

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPids() {
  if (!existsSync(pidFile)) return [];
  try {
    const data = JSON.parse(readFileSync(pidFile, 'utf8'));
    return Array.isArray(data.pids) ? data.pids.filter((n) => Number.isInteger(n)) : [];
  } catch {
    return [];
  }
}

function stop() {
  const pids = readPids();
  for (const pid of pids) {
    if (!alive(pid)) continue;
    try {
      process.kill(pid);
    } catch {
      // Уже вышел.
    }
  }
  if (existsSync(pidFile)) unlinkSync(pidFile);
  console.log(pids.length ? 'Остановлено.' : 'Не было запущено.');
}

if (process.argv[2] === 'stop') {
  stop();
  process.exit(0);
}

const running = readPids().filter(alive);
if (running.length > 0) {
  console.log(`Уже работает (pid ${running.join(', ')}). Остановить: npm run stay:stop`);
  process.exit(0);
}

mkdirSync(dir, { recursive: true });
const log = openSync(logFile, 'a');

function detach(args) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  return child.pid;
}

const web = detach([
  path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next'),
  'dev',
  '--hostname',
  '127.0.0.1',
  '--port',
  process.env.PORT || '9999',
]);
const bot = detach([path.join(root, 'scripts', 'bot-poll.mjs')]);
writeFileSync(pidFile, JSON.stringify({ pids: [web, bot], at: new Date().toISOString() }));
const port = process.env.PORT || '9999';
console.log(`Работает без этого окна. Сайт: http://localhost:${port}`);
console.log(`Лог: ${logFile}`);
console.log('Остановить: npm run stay:stop');
