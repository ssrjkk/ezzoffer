import { NextResponse } from 'next/server';
import { requireSubscription } from '@/lib/api';
import { db } from '@/lib/db';
import { isPlanActive, hasTopAccess, isOwner } from '@/lib/plans';
import { enhanceResume, scoreResume, detectKeywords } from '@/lib/resume-enhance';
import { enhanceResumeWithAi, enhanceResumeAIFirst, aiConfigured } from '@/lib/ai';
import { parseParamId } from '@/lib/http';
import { rateLimit } from '@/lib/rate-limit';

/**
 * Улучшение резюме вызывает внешний AI-провайдер (или дорогой локальный разбор)
 * и перезаписывает содержимое. Без лимита один запрос в цикле выжигал бы
 * API-ключ владельца сервиса и перезаписывал резюме мусором.
 */
const AI_LIMIT = { windowMs: 60 * 60 * 1000, max: 20 };

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const access = await requireSubscription();
  if ('error' in access) return access.error;
  const { user } = access;

  /*
   * Улучшение — тарифная фича.
   *
   * Вызов уходит во внешний ИИ за ключ владельца (AI_API_KEY): каждый запрос
   * стоит денег и жжёт квоту. Без гейта любой зарегистрированный выжигал бы
   * ключ в цикле — rate-limit (20/час) лишь растягивал бы это во времени.
   * 402, а не 403: дело не в запрете, а в оплате — семантически точно.
   *
   * Тариф и роль читаются из БД, а не из объекта сессии: сессия — снимок на
   * момент входа, а срок мог истечь после. Тот же приём, что в applications
   * route. Поля выбираются поимённо — значит, role нужно дописать в SELECT явно,
   * иначе hasTopAccess не увидит создателя и пошлёт его в платёжные ветки.
   */
  const fresh = db.prepare('SELECT plan, plan_expires_at, role FROM users WHERE id = ?').get(user.id) as
    { plan: string; plan_expires_at: number | null; role: 'user' | 'owner' } | undefined;
  if (!fresh || !isPlanActive(fresh)) {
    return NextResponse.json(
      {
        error:
          'Улучшение резюме доступно на активном тарифе. Активируйте тариф или пробный период.',
      },
      { status: fresh ? 402 : 401 },
    );
  }

  const { id: rawId } = await ctx.params;
  const id = parseParamId(rawId);
  if (id === null) return NextResponse.json({ error: 'Некорректный id' }, { status: 400 });

  /*
   * Режим улучшения читается терпимо: старые клиенты тела не шлют вовсе,
   * и это стандартный режим, а не ошибка. Битое тело — тоже стандартный
   * режим: раньше тело игнорировалось целиком, и ломать это ради флага нельзя.
   *
   * Читаем напрямую, а не через readJson: тому нужны заголовки запроса,
   * а флаг — опциональный довесок к телу, которого может не быть вообще.
   * Потолок 1 КБ: флаг режима больше не весит, а JSON.parse без него на
   * гигабайтном теле складывал бы всё в память до проверки.
   */
  let aiFirst = false;
  try {
    const text = await request.text();
    if (text.trim() && text.length <= 1024) {
      aiFirst = (JSON.parse(text) as { mode?: unknown })?.mode === 'ai-first';
    }
  } catch {
    aiFirst = false;
  }

  /*
   * AI-first упаковка — привилегия топ-тарифа, а не отдельный товар.
   *
   * 402, а не 403: дело в оплате, как и у базового улучшения выше. Текст
   * называет конкретный тариф, иначе человек гадает, чего ему не хватает.
   */
  if (aiFirst && !hasTopAccess(fresh)) {
    return NextResponse.json(
      {
        error:
          'AI-first упаковка резюме доступна на тарифе «Эксперт» — там же она без лимитов. ' +
          'Стандартное улучшение уже применено вашим тарифом.',
      },
      { status: 402 },
    );
  }

  const resume = db
    .prepare('SELECT * FROM resumes WHERE id = ? AND user_id = ?')
    .get(id, user.id) as { id: number; content: string } | undefined;
  if (!resume) return NextResponse.json({ error: 'Резюме не найдено' }, { status: 404 });

  /*
   * Безлимит топ-тарифа: AI-first упаковка на Эксперте идёт мимо счётчика
   * 20/час. Замер делается только внутри ветки: rateLimit фиксирует попытку
   * самим вызовом, и холостой замер жег бы квоту стандартных улучшений.
   *
   * Обход действует, только если провайдер реально доступен (aiConfigured):
   * без ключа enhanceResumeAIFirst вернёт null и запрос откатится на
   * стандартное AI/правила — то есть на обычную лимитированную услугу.
   * Иначе флагом ai-first можно было бы жечь ключ владельца без счёта.
   */
  const aiFirstUnlimited = aiFirst && hasTopAccess(fresh) && aiConfigured();
  if (!isOwner(fresh) && !aiFirstUnlimited) {
    const limiter = rateLimit(`resume-improve:${user.id}`, AI_LIMIT);
    if (!limiter.allowed) {
      return NextResponse.json(
        { error: 'Слишком много улучшений подряд. Попробуйте через час.' },
        { status: 429, headers: { 'Retry-After': String(limiter.retryAfterSeconds) } },
      );
    }
  }

  const before = scoreResume(resume.content);

  /*
   * Каскад движков — сверху вниз по качеству, engine в ответе честный.
   *
   * AI-first при недоступном провайдере откатывается на стандартное AI, а не
   * на правила: молча подменять заказанную упаковку эвристиками — враньё
   * в интерфейсе («AI-first применён», а по факту нет).
   */
  const aiFirstResult = aiFirst ? await enhanceResumeAIFirst(resume.content) : null;
  // Сначала пробуем реальный ИИ-провайдер, если настроен; иначе — локальные эвристики.
  const ai = aiFirstResult ?? (await enhanceResumeWithAi(resume.content));
  const enhanced = aiFirstResult
    ? {
        content: aiFirstResult.content,
        notes: aiFirstResult.notes,
        tips: aiFirstResult.tips,
        keywords: detectKeywords(aiFirstResult.content),
        before,
        after: scoreResume(aiFirstResult.content),
        engine: 'ai-first' as const,
      }
    : ai
      ? {
          content: ai.content,
          notes: ai.notes,
          tips: ai.tips,
          keywords: detectKeywords(ai.content),
          before,
          after: scoreResume(ai.content),
          engine: 'ai' as const,
        }
      : {
          ...enhanceResume(resume.content),
          before,
          engine: 'rules' as const,
        };

  // Владение проверяется в самой записи, а не только SELECT'ом выше: см.
  // api/letters/[id]/route.ts.
  const updated = db
    .prepare(
      `UPDATE resumes SET content = ?, ai_improved = 1, updated_at = ? WHERE id = ? AND user_id = ?`,
    )
    .run(enhanced.content, Date.now(), id, user.id);
  if (updated.changes === 0) {
    return NextResponse.json({ error: 'Резюме не найдено' }, { status: 404 });
  }
  const row = db.prepare('SELECT * FROM resumes WHERE id = ?').get(id);

  return Response.json({
    resume: row,
    notes: enhanced.notes,
    tips: enhanced.tips,
    keywords: enhanced.keywords,
    score: { before: enhanced.before, after: enhanced.after },
    engine: enhanced.engine,
  });
}
