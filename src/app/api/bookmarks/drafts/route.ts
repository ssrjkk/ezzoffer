import { NextResponse } from 'next/server';
import { requireSubscription, readJson, badRequest } from '@/lib/api';
import { db } from '@/lib/db';
import { isPlanActive } from '@/lib/plans';
import { getVacancyBySlug } from '@/lib/vacancies';
import { bestResumeFor, resumeSkills, type ResumeTarget } from '@/lib/resume-targeting';
import { draftForVacancy } from '@/lib/cover-letter';
import { NO_STORE_HEADERS } from '@/lib/http';

/**
 * Черновики откликов для избранного.
 *
 * Почему отдельный роут, а не генерация внутри /api/applications: тот путь
 * отправляет отклик на площадку и требует токен hh. Здесь отклика нет —
 * человек получает сохранённый текст у себя в закладке и решает сам. Именно
 * поэтому `confirmed_sent_at` этот роут не трогает никогда: черновик не может
 * означать «отправлено».
 *
 * Письмо строится по тексту вакансии (см. cover-letter.draftForVacancy), а не
 * по шаблону «заполните анкету», и vacancy-текст берётся из снимка, который
 * пользователь импортировал сам.
 */

/** Сколько закладок за один вызов: больше — человек не прочитает, и запрос упрётся в таймаут. */
const MAX_PER_RUN = 200;
const DEFAULT_LIMIT = 50;

/** Закладки, которые переписывать нельзя: отправленные и помеченные отправленными. */
type BookmarkRow = {
  job_slug: string;
  message: string;
  confirmed_sent_at: number | null;
  source_status: 'unknown' | 'open' | 'applied' | 'archived';
};

export async function POST(request: Request) {
  const access = await requireSubscription();
  if ('error' in access) return access.error;
  const { user } = access;

  if (!isPlanActive(user)) {
    return NextResponse.json(
      { error: 'Сначала активируйте пробный период или тариф' },
      { status: 403 },
    );
  }

  const { data, error } = await readJson<{ slugs?: unknown; overwrite?: unknown; limit?: unknown }>(request);
  if (error) return error;

  const rawLimit = data?.limit ?? DEFAULT_LIMIT;
  if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit) || rawLimit < 1) {
    return badRequest('limit — число от 1 до 200.');
  }
  const limit = Math.min(Math.trunc(rawLimit), MAX_PER_RUN);
  const overwrite = data?.overwrite === true;

  let wanted: Set<string> | null = null;
  if (data?.slugs !== undefined) {
    if (!Array.isArray(data.slugs) || data.slugs.length === 0 || data.slugs.length > MAX_PER_RUN) {
      return badRequest('slugs — непустой массив до 200 строк, если нужны не все закладки.');
    }
    if (data.slugs.some((slug) => typeof slug !== 'string' || !slug.trim())) {
      return badRequest('В slugs могут быть только непустые строки.');
    }
    wanted = new Set((data.slugs as string[]).map((slug) => slug.trim()));
  }

  const resumes = db
    .prepare('SELECT id, title, content, hh_id FROM resumes WHERE user_id = ? ORDER BY updated_at DESC')
    .all(user.id) as ResumeTarget[];
  if (resumes.length === 0) {
    return NextResponse.json(
      { error: 'Сначала добавьте резюме: черновик собирается по навыкам из него, а не из воздуха.' },
      { status: 400 },
    );
  }
  // Набор навыков резюме считается один раз на резюме, а не на пару «резюме × вакансия».
  const resumeSkillSets = resumes.map(resumeSkills);

  const rows = db
    .prepare(
      `SELECT job_slug, message, confirmed_sent_at, source_status
       FROM bookmarks WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
    )
    .all(user.id) as BookmarkRow[];

  const skipped: Record<string, number> = {};
  const written: string[] = [];
  const skip = (reason: string): void => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };

  const update = db.prepare('UPDATE bookmarks SET message = ? WHERE user_id = ? AND job_slug = ?');

  const run = db.transaction(() => {
    for (const row of rows) {
      if (written.length >= limit) break;
      if (wanted && !wanted.has(row.job_slug)) continue;
      if (row.confirmed_sent_at !== null) skip('already-sent');
      else if (row.source_status === 'applied') skip('applied-on-source');
      else if (!overwrite && row.message.trim()) skip('has-message');
      else {
        const vacancy = getVacancyBySlug(row.job_slug);
        if (!vacancy) skip('not-in-catalog');
        else {
          const best = bestResumeFor(vacancy, resumes, resumeSkillSets);
          const outcome = draftForVacancy(
            vacancy,
            best,
            best ? resumes.filter((r) => r.id !== best.id) : [],
          );
          if (!outcome.ok) skip(outcome.reason);
          else {
            update.run(outcome.draft.text, user.id, row.job_slug);
            written.push(row.job_slug);
          }
        }
      }
    }
    return written.length;
  });

  const generated = run();

  return Response.json(
    {
      generated,
      skipped,
      slugs: written,
      note: 'Черновики сохранены в кабинете. На hh не отправлено ничего.',
    },
    { headers: NO_STORE_HEADERS },
  );
}
