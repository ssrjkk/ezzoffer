import { NextResponse } from 'next/server';
import { requireUser, unauthorized } from '@/lib/api';
import { armAutoApply } from '@/lib/autoapply-arm';
import { NO_STORE_HEADERS } from '@/lib/http';

/** Одна кнопка в кабинете: живой режим, снятие паузы, прогон. */
export async function POST() {
  const user = await requireUser();
  if (!user) return unauthorized();
  const result = armAutoApply(user.id);
  return NextResponse.json(result, { headers: NO_STORE_HEADERS });
}
