import { NextResponse } from 'next/server';
import { requireSubscription } from '@/lib/api';
import { armAutoApply } from '@/lib/autoapply-arm';
import { NO_STORE_HEADERS } from '@/lib/http';

/** Одна кнопка в кабинете: живой режим, снятие паузы, прогон. */
export async function POST() {
  const access = await requireSubscription();
  if ('error' in access) return access.error;
  const { user } = access;
  const result = armAutoApply(user.id);
  return NextResponse.json(result, { headers: NO_STORE_HEADERS });
}
