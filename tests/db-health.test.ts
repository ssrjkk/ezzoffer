import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { probeDatabaseWrites } from '../src/lib/db-health';

test('health write probe preserves every metadata row and reports a readonly database', () => {
  const temp = mkdtempSync(join(tmpdir(), 'ezoffer-health-'));
  const file = join(temp, 'db.sqlite');
  const writer = new Database(file, { timeout: 10_000 });
  try {
    writer.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('health:probe', 'existing'), ('status', 'ready')");
    const snapshot = writer.prepare('SELECT * FROM meta ORDER BY key').all();
    const changes = writer.prepare('SELECT total_changes() AS changes').get();
    probeDatabaseWrites(writer);
    assert.deepEqual(writer.prepare('SELECT * FROM meta ORDER BY key').all(), snapshot);
    assert.deepEqual(writer.prepare('SELECT total_changes() AS changes').get(), changes);
    assert.equal(writer.pragma('busy_timeout', { simple: true }), 10_000);

    const reader = new Database(file, { readonly: true, timeout: 1234 });
    try {
      assert.throws(() => probeDatabaseWrites(reader), { code: 'SQLITE_READONLY' });
      assert.equal(reader.pragma('busy_timeout', { simple: true }), 1234);
      assert.deepEqual(reader.prepare('SELECT * FROM meta ORDER BY key').all(), snapshot);
    } finally {
      reader.close();
    }
  } finally {
    writer.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test('health probe fails quickly under a held writer lock and restores the normal timeout', () => {
  const temp = mkdtempSync(join(tmpdir(), 'ezoffer-health-lock-'));
  const file = join(temp, 'db.sqlite');
  const writer = new Database(file, { timeout: 10_000 });
  writer.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const blocker = new Database(file);
  try {
    blocker.exec('BEGIN IMMEDIATE');
    const start = performance.now();
    assert.throws(() => probeDatabaseWrites(writer), { code: 'SQLITE_BUSY' });
    assert.ok(performance.now() - start < 2500, 'health check used the normal 10s timeout');
    assert.equal(writer.pragma('busy_timeout', { simple: true }), 10_000);
    blocker.exec('ROLLBACK');
    probeDatabaseWrites(writer);
  } finally {
    blocker.close();
    writer.close();
    rmSync(temp, { recursive: true, force: true });
  }
});
