import test, { before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { loginAs, logout, readJson, useInMemoryDb, write } from './helpers/route-session';

/**
 * Кабинет создателя: список и выдача тарифа только при users.role = owner.
 * Сессия без строки в БД панели не открывает — роль читается заново.
 */

let db: ReturnType<typeof import('../src/lib/db').createDatabase>;

before(async () => {
  useInMemoryDb();
  db = (await import('../src/lib/db')).db;
});

beforeEach(() => {
  for (const table of [
    'entitlements',
    'payments',
    'pending_refunds',
    'sessions',
    'users',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  logout();
});

function makeUser(
  id: number,
  over: { email?: string; plan?: string; role?: 'user' | 'owner'; verified?: number } = {},
): void {
  db.prepare(
    `INSERT INTO users (id, email, password_hash, name, plan, plan_expires_at, role, created_at, email_verified)
     VALUES (?, ?, 'h', 'Имя', ?, NULL, ?, ?, ?)`,
  ).run(
    id,
    over.email ?? `u${id}@example.test`,
    over.plan ?? 'none',
    over.role ?? 'user',
    Date.now(),
    over.verified ?? 1,
  );
}

test('без сессии список закрыт', async () => {
  const { GET } = await import('../src/app/api/admin/users/route');
  const res = await GET(new Request('http://localhost/api/admin/users'));
  assert.equal(res.status, 401);
});

test('обычный пользователь получает 403 и на список, и на выдачу', async () => {
  makeUser(2);
  loginAs({ id: 2, role: 'user' });
  const list = await import('../src/app/api/admin/users/route');
  const res = await list.GET(new Request('http://localhost/api/admin/users'));
  assert.equal(res.status, 403);
  const one = await import('../src/app/api/admin/users/[id]/route');
  const patched = await one.PATCH(write('PATCH', { grantPlan: 'expert' }), {
    params: Promise.resolve({ id: '2' }),
  });
  assert.equal(patched.status, 403);
  const row = db.prepare('SELECT plan FROM users WHERE id = 2').get() as { plan: string };
  assert.equal(row.plan, 'none', 'отказ не должен был выдать тариф');
});

test('создатель выдаёт тариф, видит его в списке и может снять', async () => {
  makeUser(1, { role: 'owner', email: 'owner@example.test' });
  makeUser(2, { email: 'person@example.test' });
  loginAs({ id: 1, role: 'owner' });
  const one = await import('../src/app/api/admin/users/[id]/route');
  const granted = await one.PATCH(write('PATCH', { grantPlan: 'expert' }), {
    params: Promise.resolve({ id: '2' }),
  });
  assert.equal(granted.status, 200);
  const body = await readJson<{ user: { plan: string; planExpiresAt: number | null } }>(granted);
  assert.equal(body.user.plan, 'expert');
  assert.ok(body.user.planExpiresAt && body.user.planExpiresAt > Date.now());

  const list = await import('../src/app/api/admin/users/route');
  const found = await list.GET(new Request('http://localhost/api/admin/users?q=person@example.test'));
  const listed = await readJson<{ users: { email: string; plan: string }[] }>(found);
  assert.equal(listed.users.length, 1);
  assert.equal(listed.users[0]!.plan, 'expert');

  const cleared = await one.PATCH(write('PATCH', { clearPlan: true }), {
    params: Promise.resolve({ id: '2' }),
  });
  assert.equal(cleared.status, 200);
  const after = await readJson<{ user: { plan: string } }>(cleared);
  assert.equal(after.user.plan, 'none');
});

test('неизвестный тариф не записывается', async () => {
  makeUser(1, { role: 'owner' });
  makeUser(2);
  loginAs({ id: 1, role: 'owner' });
  const one = await import('../src/app/api/admin/users/[id]/route');
  const res = await one.PATCH(write('PATCH', { grantPlan: 'forever-free' }), {
    params: Promise.resolve({ id: '2' }),
  });
  assert.equal(res.status, 400);
  const row = db.prepare('SELECT plan FROM users WHERE id = 2').get() as { plan: string };
  assert.equal(row.plan, 'none');
});

test('создатель не снимает роль с себя', async () => {
  makeUser(1, { role: 'owner' });
  loginAs({ id: 1, role: 'owner' });
  const one = await import('../src/app/api/admin/users/[id]/route');
  const res = await one.PATCH(write('PATCH', { role: 'user' }), {
    params: Promise.resolve({ id: '1' }),
  });
  assert.equal(res.status, 400);
  const row = db.prepare('SELECT role FROM users WHERE id = 1').get() as { role: string };
  assert.equal(row.role, 'owner');
});
