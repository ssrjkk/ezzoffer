import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { fakeUser, loginAs, logout, useInMemoryDb } from './helpers/route-session';
import { isOwner, isPlanActive } from '../src/lib/plans';

before(() => useInMemoryDb());

test('feature APIs deny anonymous, inactive, expired and unknown plans before reading data', async () => {
  const { GET } = await import('../src/app/api/jobs/route');
  const request = new Request('http://127.0.0.1/api/jobs');
  logout();
  assert.equal((await GET(request)).status, 401);
  for (const account of [
    { plan: 'none', plan_expires_at: null },
    { plan: 'expert-14', plan_expires_at: Date.now() - 1 },
    { plan: 'unknown', plan_expires_at: Date.now() + 60_000 },
  ]) {
    loginAs(account);
    const res = await GET(request);
    assert.equal(res.status, 403);
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  }
  loginAs({ plan: 'start-7', plan_expires_at: Date.now() + 60_000 });
  assert.equal((await GET(request)).status, 200);
});

test('configured owner is the only verified identity with the subscription exemption', async (t) => {
  const previous = { publisher: process.env.EZOFFER_PUBLISHER, email: process.env.OWNER_EMAIL, strict: process.env.EZOFFER_REQUIRE_OWNER_EMAIL };
  process.env.EZOFFER_PUBLISHER = '1';
  process.env.OWNER_EMAIL = 'owner@example.test';
  t.after(() => {
    if (previous.publisher === undefined) delete process.env.EZOFFER_PUBLISHER;
    else process.env.EZOFFER_PUBLISHER = previous.publisher;
    if (previous.email === undefined) delete process.env.OWNER_EMAIL;
    else process.env.OWNER_EMAIL = previous.email;
    if (previous.strict === undefined) delete process.env.EZOFFER_REQUIRE_OWNER_EMAIL;
    else process.env.EZOFFER_REQUIRE_OWNER_EMAIL = previous.strict;
  });
  const owner = fakeUser({
    role: 'owner', email: 'owner@example.test', plan: 'none', plan_expires_at: null,
  });
  assert.equal(isOwner(owner), true);
  assert.equal(isPlanActive(owner), true);
  assert.equal(isOwner({ ...owner, email_verified: 0 }), false);
  assert.equal(isOwner({ ...owner, email: 'former@example.test' }), false);
  assert.equal(isOwner({ ...owner, role: 'user' }), false);
  const { GET } = await import('../src/app/api/jobs/route');
  loginAs(owner);
  assert.equal((await GET(new Request('http://127.0.0.1/api/jobs'))).status, 200);
  process.env.EZOFFER_REQUIRE_OWNER_EMAIL = '1';
  delete process.env.OWNER_EMAIL;
  assert.equal(isPlanActive(owner), false);
  process.env.OWNER_EMAIL = 'owner@example.test';
  process.env.EZOFFER_PUBLISHER = '0';
  assert.equal(isPlanActive(owner), false);
});

test('bot gates paid commands and leaves unlink, help and emergency pause available', async () => {
  const { replyFor } = await import('../src/lib/telegram-bot');
  const account = fakeUser({ plan: 'none', plan_expires_at: null });
  for (const command of ['поиск', 'избранное', 'навыки', 'собеседование', 'подработка', 'run']) {
    const reply = replyFor(command, '', account);
    assert.match(reply.text, /активируйте тариф/);
    assert.equal(reply.action, undefined);
  }
  assert.equal(replyFor('stop', '', account).action, 'pause');
  assert.equal(replyFor('logout', '', account).action, 'unlink');
  assert.ok(replyFor('help', '', account).text);
});

test('alternate resume-variant endpoint enforces the same subscribed resume capacity', async () => {
  const { db } = await import('../src/lib/db');
  const id = 31001;
  db.prepare(`INSERT INTO users (id, email, password_hash, created_at, plan, plan_expires_at)
    VALUES (?, 'quota@example.test', 'hash', 0, 'start', ?)`).run(id, Date.now() + 60_000);
  const insert = db.prepare(`INSERT INTO resumes (user_id, title, content, created_at, updated_at)
    VALUES (?, 'Пример', 'Пример', 0, 0)`);
  const source = insert.run(id).lastInsertRowid;
  for (let i = 1; i < 5; i++) insert.run(id);
  loginAs({ id, plan: 'start', plan_expires_at: Date.now() + 60_000 });
  const { POST } = await import('../src/app/api/resumes/[id]/variants/route');
  const req = new Request('http://127.0.0.1/api/resumes/1/variants', { method: 'POST' });
  const res = await POST(req, { params: Promise.resolve({ id: String(source) }) });
  assert.equal(res.status, 403);
  assert.match((await res.json()).error, /доступно 5 резюме/);
});
