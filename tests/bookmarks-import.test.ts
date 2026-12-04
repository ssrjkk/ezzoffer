import test, { before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { loginAs, logout, post, useInMemoryDb } from './helpers/route-session';

let db: import('better-sqlite3').Database;
let importRoute: typeof import('../src/app/api/bookmarks/import-hh/route');
let bookmarksRoute: typeof import('../src/app/api/bookmarks/route');

before(async () => {
  useInMemoryDb();
  db = (await import('../src/lib/db')).db;
  importRoute = await import('../src/app/api/bookmarks/import-hh/route');
  bookmarksRoute = await import('../src/app/api/bookmarks/route');
});

beforeEach(() => {
  db.exec('DELETE FROM bookmarks; DELETE FROM applications; DELETE FROM users; DELETE FROM vacancies;');
  for (const id of [1, 2]) {
    db.prepare('INSERT INTO users (id,email,password_hash,created_at) VALUES (?,?,?,?)')
      .run(id, `${id}@test.invalid`, 'not-used', Date.now());
  }
  loginAs({ id: 1 });
});

const vacancy = { id: '123456', title: 'Python / RAG Engineer', company: 'Test company', salary: 'от 200000 ₽', description: 'Python, RAG, PostgreSQL', remote: true };
const importVacancies = (rows: unknown = [vacancy]) => importRoute.POST(post({ vacancies: rows }));
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

for (const rows of [null, [], [{}], [{ ...vacancy, id: 'https://localhost' }], [{ ...vacancy, title: 123 }], [{ ...vacancy, remote: 'yes' }], [vacancy, { ...vacancy, id: 'invalid' }]]) {
  test(`reject invalid import atomically: ${JSON.stringify(rows)}`, async () => {
    const result = await importVacancies(rows);
    assert.equal(result.status, 400);
    assert.equal(count('bookmarks'), 0);
    assert.equal(count('vacancies'), 0);
  });
}

test('imports only into current user bookmarks without hh requests or sent status', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Import must not access the network'); };
  try {
    const response = await importVacancies();
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.imported, 1);
    assert.equal(result.bookmarks[0].description, vacancy.description);
    assert.equal(result.bookmarks[0].message, '');
    assert.equal(result.bookmarks[0].confirmedSentAt, null);
    assert.equal(result.bookmarks[0].sourceUrl, 'https://hh.ru/vacancy/123456');
    assert.equal(count('applications'), 0);
    loginAs({ id: 2 });
    assert.deepEqual((await (await bookmarksRoute.GET()).json()).bookmarks, []);
  } finally {
    globalThis.fetch = original;
  }
});

test('reimport is idempotent and preserves exact individual draft', async () => {
  await importVacancies([vacancy, vacancy]);
  const message = '  Python и RAG.\nТолько проверенный опыт.  ';
  assert.equal((await bookmarksRoute.PATCH(post({ slug: 'hh-123456', message }))).status, 200);
  const repeated = await (await importVacancies([{ ...vacancy, title: 'Updated vacancy' }])).json();
  assert.equal(repeated.imported, 0);
  assert.equal(count('bookmarks'), 1);
  assert.equal(repeated.bookmarks[0].message, message);
  assert.equal(repeated.bookmarks[0].title, 'Updated vacancy');
  assert.equal(repeated.bookmarks[0].confirmedSentAt, null);
});

test('requires session for import and draft editing', async () => {
  logout();
  assert.equal((await importVacancies()).status, 401);
  assert.equal((await bookmarksRoute.PATCH(post({ slug: 'hh-123456', message: 'text' }))).status, 401);
});

test('another user cannot modify draft or confirm its sending', async () => {
  await importVacancies();
  loginAs({ id: 2 });
  assert.equal((await bookmarksRoute.PATCH(post({ slug: 'hh-123456', message: 'foreign', confirmedSent: true }))).status, 404);
  const row = db.prepare('SELECT message, confirmed_sent_at FROM bookmarks WHERE user_id=1').get();
  assert.deepEqual(row, { message: '', confirmed_sent_at: null });
});

test('only explicit confirmation marks a saved message, editing invalidates it', async () => {
  await importVacancies();
  const saved = await (await bookmarksRoute.PATCH(post({ slug: 'hh-123456', message: 'Personal letter' }))).json();
  assert.equal(saved.bookmark.confirmedSentAt, null);
  const marked = await (await bookmarksRoute.PATCH(post({ slug: 'hh-123456', message: 'Personal letter', confirmedSent: true }))).json();
  assert.ok(marked.bookmark.confirmedSentAt > 0);
  assert.equal(count('applications'), 0);
  const edited = await (await bookmarksRoute.PATCH(post({ slug: 'hh-123456', message: 'Changed letter' }))).json();
  assert.equal(edited.bookmark.confirmedSentAt, null);
});

test('snapshot statuses remain separate from manual sending confirmation', async () => {
  const response = await importVacancies([{ ...vacancy, status: 'applied' }, { ...vacancy, id: '234567', status: 'archived' }]);
  const items = (await response.json()).bookmarks;
  assert.deepEqual(items.map((b: { sourceStatus: string }) => b.sourceStatus).sort(), ['applied', 'archived']);
  assert.ok(items.every((b: { confirmedSentAt: number | null }) => b.confirmedSentAt === null));
  assert.equal(count('applications'), 0);
  assert.equal((await importVacancies([{ ...vacancy, status: ['open'] }])).status, 400);
});

test('malformed draft and confirmation payloads leave draft unchanged', async () => {
  await importVacancies();
  for (const data of [null, {}, { slug: 'hh-123456', message: 7 }, { slug: 'hh-123456', message: 'x'.repeat(10001) }, { slug: 'hh-123456', message: '', confirmedSent: true }, { slug: 'hh-123456', message: 'x', confirmedSent: 'yes' }]) {
    assert.equal((await bookmarksRoute.PATCH(post(data))).status, 400);
  }
  assert.equal((await (await bookmarksRoute.GET()).json()).bookmarks[0].message, '');
});
