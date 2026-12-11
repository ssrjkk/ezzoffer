import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

function withLauncher(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'ez-hosting-'));
  try {
    const scripts = join(root, 'scripts');
    mkdirSync(scripts);
    copyFileSync(new URL('../scripts/start-hosting.mjs', import.meta.url), join(scripts, 'start-hosting.mjs'));
    writeFileSync(join(root, 'server.js'), `
      console.log('PROBE ' + JSON.stringify({
        host: process.env.HOSTNAME,
        port: process.env.PORT,
        db: process.env.EZOFFER_DB_PATH
      }));
    `);
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function start(root: string, env: Record<string, string | undefined>) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'start-hosting.mjs')], {
    cwd: root, env: { NODE_ENV: 'test', ...env }, encoding: 'utf8', timeout: 10_000,
  });
}

test('flat hosting package accepts an assigned IPv6 address and external SQLite path', () => {
  withLauncher((root) => {
    const db = join(root, 'persistent', 'pilot.sqlite');
    const res = start(root, { APP_HOST: '::1', PORT: '4242', SERVER_PORT: '5555', EZOFFER_DB_PATH: db });
    assert.equal(res.status, 0, res.stderr);
    const line = res.stdout.split('\n').find((row) => row.startsWith('PROBE '));
    assert.ok(line);
    assert.deepEqual(JSON.parse(line.slice(6)), { host: '::1', port: '4242', db });
  });
});

test('default panel binding remains unchanged, and non-IP inputs fail before Node server starts', () => {
  withLauncher((root) => {
    const normal = start(root, { SERVER_PORT: '4310' });
    assert.equal(normal.status, 0);
    assert.match(normal.stdout, /"host":"0\.0\.0\.0","port":"4310"/);
    for (const vars of [{ APP_HOST: 'pilot.example.org' }, { PORT: '65536' }]) {
      const invalid = start(root, vars);
      assert.equal(invalid.status, 1);
      assert.doesNotMatch(invalid.stdout, /PROBE/);
    }
  });
});

test('unexpected server termination is not reported as a successful hosting exit', {
  skip: process.platform === 'win32',
}, () => {
  withLauncher((root) => {
    writeFileSync(join(root, 'server.js'), "process.kill(process.pid, 'SIGTERM');");
    const res = start(root, {});
    assert.equal(res.status, 143, res.stderr);
    assert.match(res.stderr, /SIGTERM/);
  });
});

test('an intentional hosting SIGTERM still stops cleanly', {
  skip: process.platform === 'win32',
  timeout: 10_000,
}, async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'ez-hosting-stop-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  const launcher = join(root, 'scripts', 'start-hosting.mjs');
  copyFileSync(new URL('../scripts/start-hosting.mjs', import.meta.url), launcher);
  writeFileSync(join(root, 'server.js'), 'console.log("FIXTURE_READY"); setInterval(() => {}, 1000);');
  const child = spawn(process.execPath, [launcher], {
    cwd: root, env: { NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  context.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); });
  const exited = once(child, 'exit');
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
    if (output.includes('FIXTURE_READY')) child.kill('SIGTERM');
  });
  assert.deepEqual(await exited, [0, null]);
});
