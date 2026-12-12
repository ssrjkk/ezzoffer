import { NextResponse } from 'next/server';
import { requireSubscription, readJson } from '@/lib/api';
import { db } from '@/lib/db';
import { listBookmarks } from '@/lib/bookmarks';
import { getVacancyBySlug } from '@/lib/vacancies';
import { NO_STORE_HEADERS } from '@/lib/http';

/**
 * Избранные вакансии.
 *
 * Недостающая вещь, без которой воронка рвётся: человек видит хорошую
 * вакансию вечером, вспоминает про неё утром — а каталог к тому моменту
 * обновился, и вакансия ушла из выдачи. Без закладки он её теряет.
 *
 * Намеренно хранится slug, а не копия вакансии. Копия разъехалась бы с
 * оригиналом: изменилась зарплата или компания закрылась, а в избранном лежит
 * старый текст, который выглядит как актуальный. Ссылка честнее: открыли —
 * увидели, что там сейчас.
 */

export async function GET() {
  const access = await requireSubscription();
  if ('error' in access) return access.error;
  const { user } = access;

  return Response.json({ bookmarks: listBookmarks(user.id) }, { headers: NO_STORE_HEADERS });
}

export async function POST(request: Request) {
  const access = await requireSubscription();
  if ('error' in access) return access.error;
  const { user } = access;

  const { data, error } = await readJson<{ slug?: string }>(request);
  if (error) return error;

  const slug = (data?.slug ?? '').trim();
  if (!slug) return NextResponse.json({ error: 'Не указана вакансия' }, { status: 400 });

  // Привязка только к существующей вакансии: иначе в избранном копились бы
  // пустые записи от битых ссылок, и человек не смог бы их объяснить.
  if (!getVacancyBySlug(slug)) {
    return NextResponse.json({ error: 'Вакансия не найдена' }, { status: 404 });
  }

  db.prepare(
    'INSERT OR IGNORE INTO bookmarks (user_id, job_slug, created_at) VALUES (?, ?, ?)',
  ).run(user.id, slug, Date.now());

  return Response.json({ ok: true, slug }, { headers: NO_STORE_HEADERS });
}

export async function PATCH(request: Request) {
  const access = await requireSubscription();
  if ('error' in access) return access.error;
  const { user } = access;
  const { data, error } = await readJson<{
    slug?: unknown;
    message?: unknown;
    confirmedSent?: unknown;
  }>(request);
  if (error) return error;
  if (typeof data?.slug !== 'string' || !data.slug.trim() ||
      typeof data.message !== 'string' || data.message.length > 10000 ||
      (data.confirmedSent !== undefined && typeof data.confirmedSent !== 'boolean')) {
    return NextResponse.json({ error: 'Укажите вакансию и текст письма до 10000 символов.' }, { status: 400 });
  }
  if (data.confirmedSent === true && !data.message.trim()) {
    return NextResponse.json({ error: 'Сначала сохраните отправленный текст письма.' }, { status: 400 });
  }
  const bookmark = db.prepare('SELECT message, confirmed_sent_at FROM bookmarks WHERE user_id = ? AND job_slug = ?')
    .get(user.id, data.slug) as { message: string; confirmed_sent_at: number | null } | undefined;
  if (!bookmark) {
    return NextResponse.json({ error: 'Закладка не найдена' }, { status: 404 });
  }
  const confirmedAt = data.confirmedSent === true ? (bookmark.message === data.message ? bookmark.confirmed_sent_at ?? Date.now() : Date.now())
    : data.confirmedSent === false || bookmark.message !== data.message ? null : bookmark.confirmed_sent_at;
  db.prepare('UPDATE bookmarks SET message = ?, confirmed_sent_at = ? WHERE user_id = ? AND job_slug = ?')
    .run(data.message, confirmedAt, user.id, data.slug);
  return Response.json({ bookmark: listBookmarks(user.id).find((b) => b.slug === data.slug) }, { headers: NO_STORE_HEADERS });
}

export async function DELETE(request: Request) {
  const access = await requireSubscription();
  if ('error' in access) return access.error;
  const { user } = access;

  const { data, error } = await readJson<{ slug?: string }>(request);
  if (error) return error;

  const slug = (data?.slug ?? '').trim();
  if (!slug) return NextResponse.json({ error: 'Не указана вакансия' }, { status: 400 });

  // user_id в условии обязателен: без него удаление сняло бы чужую закладку.
  db.prepare('DELETE FROM bookmarks WHERE user_id = ? AND job_slug = ?').run(user.id, slug);

  return Response.json({ ok: true, slug }, { headers: NO_STORE_HEADERS });
}
