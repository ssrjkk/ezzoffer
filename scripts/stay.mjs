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
import { spawn, spawnSync } from 'node:child_process';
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
const cert = spawnSync(process.execPath, [path.join(root, 'scripts', 'localhost-cert.mjs')], {
  cwd: root,
  encoding: 'utf8',
});
if (cert.stdout) process.stdout.write(cert.stdout);
if (cert.stderr) process.stderr.write(cert.stderr);
if (cert.status !== 0 && cert.status !== 10) process.exit(cert.status ?? 1);
const renewed = cert.status === 10;
if (running.length > 0 && renewed) {
  stop();
} else if (running.length > 0) {
  console.log(`Уже работает (pid ${running.join(', ')}). Остановить: npm run stay:stop`);
  process.exit(0);
}

mkdirSync(dir, { recursive: true });
const log = openSync(logFile, 'a');
const certDir = path.join(dir, 'https');
const certFile = path.join(certDir, 'localhost.pem');
const keyFile = path.join(certDir, 'localhost-key.pem');
const caFile = path.join(certDir, 'ca.pem');

function detach(args, extraEnv = {}) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
    env: { ...process.env, ...extraEnv },
  });
  child.unref();
  return child.pid;
}

const port = process.env.PORT || '9999';
const web = detach([
  path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next'),
  'dev',
  '--hostname',
  '127.0.0.1',
  '--port',
  port,
  '--experimental-https',
  '--experimental-https-key',
  keyFile,
  '--experimental-https-cert',
  certFile,
]);
const bot = detach([path.join(root, 'scripts', 'bot-poll.mjs')], {
  NODE_EXTRA_CA_CERTS: caFile,
  SITE_URL: process.env.SITE_URL || `https://localhost:${port}`,
});
writeFileSync(pidFile, JSON.stringify({ pids: [web, bot], at: new Date().toISOString() }));
console.log(`Работает без этого окна. Сайт: https://localhost:${port}`);
console.log('Доверять нужно один раз: data/https/ca.pem. Сертификат сайта обновляется сам.');
console.log(`Лог: ${logFile}`);
console.log('Остановить: npm run stay:stop');
