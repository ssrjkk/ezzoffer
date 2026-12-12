import { requireSubscription, readJson, badRequest } from '@/lib/api';
import { db } from '@/lib/db';
import { listBookmarks } from '@/lib/bookmarks';
import { mapHhVacancy } from '@/lib/vacancies/hh';
import { getVacancyBySlug, upsertMany, type Vacancy } from '@/lib/vacancies';
import { NO_STORE_HEADERS } from '@/lib/http';

export async function POST(request: Request) {
  const access = await requireSubscription();
  if ('error' in access) return access.error;
  const { user } = access;
  const { data, error } = await readJson<{ vacancies?: unknown }>(request);
  if (error) return error;
  if (!Array.isArray(data?.vacancies) || data.vacancies.length === 0 || data.vacancies.length > 500) {
    return badRequest('Передайте от 1 до 500 вакансий в массиве vacancies.');
  }

  const vacancies = new Map<string, Vacancy>();
  for (const item of data.vacancies) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return badRequest('Некорректная запись вакансии.');
    }
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || !/^[1-9]\d{0,11}$/.test(row.id) ||
        typeof row.title !== 'string' || !row.title.trim() || row.title.length > 300 ||
        typeof row.company !== 'string' || !row.company.trim() || row.company.length > 300) {
      return badRequest('У каждой вакансии нужны числовой id, title и company (до 300 символов).');
    }
    for (const [key, max] of [['salary', 200], ['city', 100], ['description', 15000]] as const) {
      if (row[key] !== undefined && (typeof row[key] !== 'string' || row[key].length > max)) {
        return badRequest(`Некорректное поле ${key}: ожидается текст до ${max} символов.`);
      }
    }
    if (row.remote !== undefined && typeof row.remote !== 'boolean') {
      return badRequest('Поле remote должно быть логическим значением.');
    }
    if (row.status !== undefined && (typeof row.status !== 'string' || !['unknown', 'open', 'applied', 'archived'].includes(row.status))) {
      return badRequest('Неизвестный статус вакансии.');
    }
  }
  for (const item of data.vacancies) {
    const row = item as { id: string; title: string; company: string; salary?: string; city?: string; description?: string; remote?: boolean };
    const existing = getVacancyBySlug(`hh-${row.id}`);
    const vacancy = existing ?? mapHhVacancy({
      id: row.id,
      name: row.title.trim(),
      employer: { name: row.company.trim() },
      area: { name: typeof row.city === 'string' ? row.city.trim() : '' },
      alternate_url: `https://hh.ru/vacancy/${row.id}`,
      schedule: row.remote === true ? { id: 'remote' } : undefined,
    })!;
    vacancy.title = row.title.trim();
    vacancy.company = row.company.trim();
    if (typeof row.salary === 'string') vacancy.salary = row.salary.trim() || 'не указана';
    else if (!existing) vacancy.salary = 'не указана';
    if (typeof row.city === 'string') vacancy.city = row.city.trim();
    else if (!existing) vacancy.city = '';
    if (typeof row.description === 'string') vacancy.about = row.description;
    else if (!existing) vacancy.about = '';
    if (row.remote === true) vacancy.format = 'Удалённо';
    if (!existing) vacancy.posted = 'дата не импортирована';
    vacancies.set(vacancy.slug, vacancy);
  }

  const imported = db.transaction(() => {
    upsertMany([...vacancies.values()]);
    const insert = db.prepare('INSERT OR IGNORE INTO bookmarks (user_id, job_slug, created_at) VALUES (?, ?, ?)');
    let added = 0;
    for (const vacancy of vacancies.values()) {
      added += insert.run(user.id, vacancy.slug, Date.now()).changes;
    }
    const updateStatus = db.prepare('UPDATE bookmarks SET source_status = ? WHERE user_id = ? AND job_slug = ?');
    for (const row of data.vacancies as { id: string; status?: string }[]) {
      if (row.status !== undefined) updateStatus.run(row.status, user.id, `hh-${row.id}`);
    }
    return added;
  })();
  return Response.json({ imported, bookmarks: listBookmarks(user.id) }, { headers: NO_STORE_HEADERS });
}
