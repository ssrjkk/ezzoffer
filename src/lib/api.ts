import { NextResponse } from 'next/server';
import { getCurrentUser } from './auth';
import { isPlanActive, planLabel, resumeLimitFor } from './plans';
import { NO_STORE_HEADERS } from './http';
import { db, type User } from './db';
import { toPositiveNumber, validateSalaryRange } from './validate';

export { toPositiveNumber, validateSalaryRange };

export async function requireUser() {
  const user = await getCurrentUser();
  if (!user) return null;
  return user as User;
}

export async function requireSubscription(): Promise<{ user: User } | { error: NextResponse }> {
  const user = await requireUser();
  if (!user) return { error: unauthorized() };
  if (!isPlanActive(user)) {
    return { error: NextResponse.json(
      { error: 'Сначала активируйте пробный период или тариф' },
      { status: 403, headers: NO_STORE_HEADERS },
    ) };
  }
  return { user };
}

/** Call at the point of a new local resume insert, not on read/update. */
export function newResumeQuotaError(user: User): NextResponse | null {
  const limit = resumeLimitFor(user);
  if (limit <= 0) return null;
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM resumes WHERE user_id = ?')
    .get(user.id) as { count: number };
  return count >= limit
    ? NextResponse.json(
      { error: `На тарифе «${planLabel(user)}» доступно ${limit} резюме. Обновите тариф для большего количества.` },
      { status: 403, headers: NO_STORE_HEADERS },
    )
    : null;
}

export function unauthorized() {
  return NextResponse.json({ error: 'Требуется авторизация' }, { status: 401 });
}

export function badRequest(message: string) {
  return NextResponse.json({ error: message }, { status: 400 });
}

/**
 * Потолок тела JSON-запроса в символах: резюме и письма режутся раньше
 * (20 000 символов на поле).
 */
const MAX_JSON_CHARS = 200_000;
/*
 * Грубая страховка чтения в байтах — на порядок выше символьного лимита.
 *
 * Символьный лимит проверяется после декодирования, а до него тело — это
 * байты: кириллица весит вдвое больше символов. Рвать чтение ровно на
 * 200 000 байтах значило бы резать легитимные кириллические тексты
 * (170 000 символов ≈ 340 000 байт). Поэтому поток прерывается на 2 МБ —
 * это защита памяти, а не контракт: контракт — 200 000 символов ниже.
 */
const MAX_JSON_BYTES = 2_000_000;

export async function readJson<T>(request: Request): Promise<{ data?: T; error?: NextResponse }> {  /*
   * Тело читается потоком с прерыванием, а не целиком.
   *
   * Раньше здесь было `await request.text()` и проверка длины ПОСЛЕ чтения:
   * лимит существовал, но память под тело выделялась до него. Гигабайтный
   * POST упирался в лимит уже после того, как гигабайт лёг в память, — и
   * десяток таких запросов параллельно клали процесс.
   *
   * Три рубежа: заявленная длина из заголовка (дешёвая проверка до чтения),
   * счётчик байт по ходу чтения (заголовок можно занизить или не прислать
   * вовсе при chunked-передаче) и точный символьный лимит после декодирования
   * (контракт: 200 000 символов независимо от языка текста). При превышении
   * чтение отменяется — сокет не висит.
   */
  const declared = Number(request.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) {
    return { error: badRequest('Слишком большой запрос') };
  }

  try {
    const reader = request.body?.getReader();
    // Тела может не быть вовсе (POST без body) — это пустой JSON, а не ошибка чтения.
    if (!reader) {
      return { error: badRequest('Некорректный JSON') };
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JSON_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { error: badRequest('Слишком большой запрос') };
      }
      chunks.push(value);
    }
    const total = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) {
      total.set(c, offset);
      offset += c.byteLength;
    }
    const text = new TextDecoder().decode(total);
    if (text.length > MAX_JSON_CHARS) {
      return { error: badRequest('Слишком большой запрос') };
    }
    const data = JSON.parse(text) as T;
    return { data };
  } catch {
    return { error: badRequest('Некорректный JSON') };
  }
}

/**
 * Сырое тело запроса с потолком — для вебхуков, где подпись считается именно
 * по байтам тела (HMAC) и JSON-парсинг до проверки невозможен.
 *
 * Без потолка `await request.text()` складывает всё тело в память до любых
 * проверок: вебхук открыт наружу без авторизации (доверие — подпись, а она
 * проверяется ПОСЛЕ чтения), и гигабайтный POST клал бы процесс. Рубежи те же,
 * что у readJson: заявленная длина из заголовка, затем счётчик по ходу чтения.
 */
export async function readRawText(
  request: Request,
  maxBytes = 64 * 1024,
): Promise<{ text?: string; error?: NextResponse }> {
  const declared = Number(request.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { error: badRequest('Слишком большой запрос') };
  }
  try {
    const reader = request.body?.getReader();
    if (!reader) return { text: '' };
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { error: badRequest('Слишком большой запрос') };
      }
      chunks.push(value);
    }
    const total = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) {
      total.set(c, offset);
      offset += c.byteLength;
    }
    return { text: new TextDecoder().decode(total) };
  } catch {
    return { error: badRequest('Некорректный запрос') };
  }
}
