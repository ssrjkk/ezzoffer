import { NextResponse } from 'next/server';
import { requireSubscription } from '@/lib/api';
import { getValidHhToken } from '@/lib/hh-oauth';
import { listHhResumes } from '@/lib/hh-resumes';
import { NO_STORE_HEADERS } from '@/lib/http';
import { rateLimit } from '@/lib/rate-limit';

/**
 * Список резюме пользователя на hh.ru — для выбора при импорте.
 *
 * Отдельный маршрут, а не поле в /api/resumes: список нужен до того, как
 * импорт решен, и тянуть его вместе с нашими резюме означало бы опрашивать
 * hh при каждом открытии страницы, даже если человек импортом не
 * пользуется.
 */
export async function GET() {
  const access = await requireSubscription();
  if ('error' in access) return access.error;
  const { user } = access;

  /*
   * Список тянется с hh.ru каждый раз: без лимита цикл обновлений страницы
   * (или скрипт) долбил бы площадку с токеном пользователя без ограничений.
   */
  const limiter = rateLimit(`resumes-import:${user.id}`, { windowMs: 60 * 1000, max: 20 });
  if (!limiter.allowed) {
    return NextResponse.json(
      { error: 'Слишком частые запросы. Подождите минуту.' },
      { status: 429, headers: { 'Retry-After': String(limiter.retryAfterSeconds) } },
    );
  }

  const token = (await getValidHhToken(user))?.token;
  if (!token) {
    return NextResponse.json(
      { error: 'Аккаунт hh.ru не привязан', resumes: [] },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  const resumes = await listHhResumes(token);

  return Response.json({ resumes }, { headers: NO_STORE_HEADERS });
}
