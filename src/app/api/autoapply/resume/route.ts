import { NextResponse } from 'next/server';
import { requireSubscription } from '@/lib/api';
import { db } from '@/lib/db';

/**
 * Возобновление автооткликов: снимаем глобальную паузу. Активность поисков не
 * меняется — её переключает пользователь в разделе «Вакансии».
 */
export async function POST() {
  const access = await requireSubscription();
  if ('error' in access) return access.error;
  const { user } = access;
  db.prepare('UPDATE users SET autoapply_paused = 0 WHERE id = ?').run(user.id);
  return NextResponse.json({ paused: false });
}
