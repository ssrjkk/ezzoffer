import { NextResponse } from 'next/server';
import { requireUser, unauthorized } from './api';
import { getUserById, type User } from './db';
import { NO_STORE_HEADERS } from './http';
import { isOwner } from './plans';

/** 403 без деталей: чужому незачем знать, что панель существует. */
export function adminForbidden() {
  return NextResponse.json({ error: 'Недостаточно прав' }, { status: 403, headers: NO_STORE_HEADERS });
}

/**
 * Создатель по строке в БД, а не по снимку сессии.
 *
 * Сессия могла быть выдана до смены роли. Повторное чтение users.role
 * закрывает панель сразу, как только роль сняли.
 */
export async function requireOwner(): Promise<{ user: User } | { error: NextResponse }> {
  const session = await requireUser();
  if (!session) return { error: unauthorized() };
  const fresh = getUserById(session.id);
  if (!fresh || !isOwner(fresh)) return { error: adminForbidden() };
  return { user: fresh };
}
