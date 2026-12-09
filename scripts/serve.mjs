#!/usr/bin/env node
/**
 * Сайт и бот одним процессом на переднем плане.
 *
 * Так и должен запускать systemd: процесс не отцепляется, журнал — в journalctl.
 *   npm run serve
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

const cert = spawnSync(process.execPath, [path.join(root, 'scripts', 'localhost-cert.mjs')], {
  cwd: root,
  encoding: 'utf8',
});
if (cert.stdout) process.stdout.write(cert.stdout);
if (cert.stderr) process.stderr.write(cert.stderr);
if (cert.status !== 0 && cert.status !== 10) process.exit(cert.status ?? 1);

const port = process.env.PORT || '9999';
const certDir = path.join(root, 'data', 'https');
const children = [];
let stopping = false;

function start(args, extraEnv = {}) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
  children.push(child);
  child.on('exit', (code) => {
    if (stopping) return;
    stopping = true;
    for (const other of children) other.kill('SIGTERM');
    process.exit(code && code !== 0 ? code : 1);
  });
  return child;
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
  setTimeout(() => process.exit(0), 500).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

start([
  path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next'),
  'dev',
  '--hostname',
  '127.0.0.1',
  '--port',
  port,
  '--experimental-https',
  '--experimental-https-key',
  path.join(certDir, 'localhost-key.pem'),
  '--experimental-https-cert',
  path.join(certDir, 'localhost.pem'),
]);
start([path.join(root, 'scripts', 'bot-poll.mjs')], {
  NODE_EXTRA_CA_CERTS: path.join(certDir, 'ca.pem'),
  SITE_URL: process.env.SITE_URL || `https://localhost:${port}`,
});
