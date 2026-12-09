#!/usr/bin/env node
/**
 * Локальный центр сертификации и сертификат сайта.
 *
 * CA создаётся один раз на 10 лет: его и добавляют в доверенные.
 * Сертификат localhost живёт 90 дней и перевыпускается сам, если до конца
 * осталось меньше 30 дней или он подписан не этим CA.
 *
 * Код выхода: 0 — уже годен, 10 — выпущен или обновлён, 1 — ошибка.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'data', 'https');
const caFile = path.join(dir, 'ca.pem');
const caKey = path.join(dir, 'ca-key.pem');
const certFile = path.join(dir, 'localhost.pem');
const keyFile = path.join(dir, 'localhost-key.pem');
const RENEW_WITHIN_SEC = 30 * 24 * 60 * 60;

function openssl(args) {
  const result = spawnSync('openssl', args, { encoding: 'utf8' });
  if (result.error) {
    console.error('Нужен openssl, чтобы выпустить локальный сертификат.');
    process.exit(1);
  }
  return result;
}

function must(args) {
  const result = openssl(args);
  if (result.status !== 0) {
    console.error(result.stderr || 'openssl не смог выпустить сертификат.');
    process.exit(1);
  }
}

mkdirSync(dir, { recursive: true });

let createdCa = false;
if (!existsSync(caFile) || !existsSync(caKey)) {
  const cfg = path.join(dir, 'ca.cnf');
  writeFileSync(
    cfg,
    ['[req]', 'distinguished_name=dn', 'x509_extensions=v3', 'prompt=no', '[dn]', 'CN=EZOffer Local CA', '[v3]', 'basicConstraints=critical,CA:TRUE', 'keyUsage=critical,keyCertSign,cRLSign', ''].join('\n'),
  );
  must(['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '3650', '-nodes', '-keyout', caKey, '-out', caFile, '-config', cfg]);
  rmSync(cfg, { force: true });
  createdCa = true;
}

function leafOk() {
  if (!existsSync(certFile) || !existsSync(keyFile)) return false;
  const signed = openssl(['verify', '-CAfile', caFile, certFile]);
  if (signed.status !== 0) return false;
  const fresh = openssl(['x509', '-in', certFile, '-noout', '-checkend', String(RENEW_WITHIN_SEC)]);
  return fresh.status === 0;
}

if (leafOk() && !createdCa) {
  process.exit(0);
}

const cfg = path.join(dir, 'leaf.cnf');
writeFileSync(
  cfg,
  [
    '[v3]',
    'basicConstraints=CA:FALSE',
    'keyUsage=digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '',
  ].join('\n'),
);
const csr = path.join(dir, 'localhost.csr');
must(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', csr, '-subj', '/CN=localhost']);
must([
  'x509',
  '-req',
  '-in',
  csr,
  '-CA',
  caFile,
  '-CAkey',
  caKey,
  '-CAcreateserial',
  '-out',
  certFile,
  '-days',
  '90',
  '-sha256',
  '-extfile',
  cfg,
  '-extensions',
  'v3',
]);
rmSync(csr, { force: true });
rmSync(cfg, { force: true });

if (createdCa) {
  console.log('Создан локальный центр сертификации. Один раз доверьте файл data/https/ca.pem.');
  console.log('Дальше сертификат сайта обновляется сам, заново доверять не нужно.');
} else {
  console.log('Сертификат localhost обновлён. Доверие к data/https/ca.pem менять не нужно.');
}
process.exit(10);
