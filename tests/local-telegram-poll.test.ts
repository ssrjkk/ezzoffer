import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

function run(scenario: string, localUrl = 'http://127.0.0.1:9999') {
  const directory = mkdtempSync(path.join(tmpdir(), 'ezoffer-poll-fixture-'));
  try {
    const scripts = path.join(directory, 'scripts');
    mkdirSync(scripts);
    const launcher = path.join(scripts, 'bot-poll.mjs');
    const mock = path.join(directory, 'fake-network.mjs');
    copyFileSync(path.resolve('scripts/bot-poll.mjs'), launcher);
    writeFileSync(mock, `
      globalThis.fetch = async (url, input) => {
        const parsed = new URL(url);
        if (parsed.hostname === 'api.telegram.org') {
          const method = parsed.pathname.split('/').at(-1);
          console.log('fixture:' + method);
          if (method === 'getMe') return Response.json({ok:true,result:{username:'fixture_bot'}});
          if (method === 'getWebhookInfo') {
            if (process.env.FIXTURE === 'unavailable') return Response.json({ok:false});
            const url = process.env.FIXTURE === 'existing' ? 'https://example.invalid/webhook' : '';
            return Response.json({ok:true,result:{url}});
          }
          if (method === 'getUpdates') {
            const {offset} = JSON.parse(input.body);
            console.log('fixture:offset:' + offset);
            if (offset === 0) return Response.json({ok:true,result:[{update_id:9}]});
            return Response.json({ok:false,error_code:409});
          }
          throw new Error('Unexpected Telegram method');
        }
        if (parsed.origin === 'http://127.0.0.1:9999'
            && parsed.pathname === '/api/telegram/webhook') {
          if (input.redirect !== 'error'
              || input.headers['X-Telegram-Bot-Api-Secret-Token'] !== 'fixture-webhook') {
            throw new Error('Missing local delivery safeguards');
          }
          console.log('fixture:delivery:' + JSON.parse(input.body).update_id);
          return new Response(null, {status:202});
        }
        throw new Error('Unexpected network request');
      };
    `);
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(mock).href, launcher], {
      encoding: 'utf8',
      timeout: 8_000,
      env: {
        ...process.env,
        SITE_URL: 'https://example.invalid',
        EZOFFER_TELEGRAM_POLL_URL: localUrl,
        TELEGRAM_BOT_TOKEN: '12345:offline-fixture',
        TELEGRAM_WEBHOOK_SECRET: 'fixture-webhook',
        FIXTURE: scenario,
      },
    });
    assert.ifError(result.error);
    return result;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('local poller never changes an active webhook', () => {
  const result = run('existing');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /уже есть вебхук/);
  assert.doesNotMatch(result.stdout, /fixture:(deleteWebhook|getUpdates|delivery)/);
});

test('local poller stops if Telegram did not confirm webhook state', () => {
  const result = run('unavailable');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Не удалось проверить вебхук/);
  assert.doesNotMatch(result.stdout, /fixture:(deleteWebhook|getUpdates|delivery)/);
});

test('poller rejects a non-local receiver before contacting Telegram', () => {
  const result = run('inactive', 'https://example.invalid');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /локальный адрес/);
  assert.doesNotMatch(result.stdout, /fixture:/);
});

test('local poller forwards one update, advances only after delivery, then stops on conflict', () => {
  const result = run('inactive');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /fixture:offset:0\r?\nfixture:delivery:9[\s\S]*fixture:offset:10/);
  assert.match(result.stderr, /опрос остановлен/);
  assert.doesNotMatch(result.stdout, /deleteWebhook/);
});
