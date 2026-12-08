import { writeCoverLetterWithAi } from './ai';
import { resumeMatch } from './employer-dictionary';
import type { ResumeTarget } from './resume-targeting';
import type { Vacancy } from './vacancies';

/**
 * Персонализация сопроводительного письма под конкретную вакансию.
 * Шаблонные переменные: {вакансия}, {компания}, {город}, {зарплата}, {формат}.
 * Если задан AI_API_KEY — генерируем письмо через LLM с фолбэком на шаблон.
 */

export type RenderedLetter = {
  content: string;
  engine: 'template' | 'ai';
};

export function renderLetterTemplate(template: string, vacancy: Vacancy): string {
  const salary = vacancy.salary || 'по договорённости';
  const map: Record<string, string> = {
    '{вакансия}': vacancy.title,
    '{компания}': vacancy.company,
    '{город}': vacancy.city || 'Россия',
    '{зарплата}': salary,
    '{формат}': vacancy.format || '—',
  };
  return template.replace(
    /\{вакансия\}|\{компания\}|\{город\}|\{зарплата\}|\{формат\}/g,
    (m) => map[m] ?? m,
  );
}

export async function personalizeLetter(
  template: string,
  vacancy: Vacancy,
  resumeContent: string,
): Promise<RenderedLetter> {
  // Сначала пробуем реальный LLM, если настроен.
  const ai = await writeCoverLetterWithAi(
    { title: vacancy.title, company: vacancy.company, about: vacancy.about },
    resumeContent,
  );
  if (ai && ai.trim().length > 20) {
    return { content: ai.trim(), engine: 'ai' };
  }
  return { content: renderLetterTemplate(template, vacancy), engine: 'template' };
}

/*
 * Черновик письма по тексту вакансии — без LLM и без токена hh.
 *
 * Нужен потому, что шаблон «Меня заинтересовала ваша вакансия» не отвечает
 * работодателю ни на что, а LLM ключа у пользователя может не быть. Здесь
 * письмо собирается из того, что уже посчитано словарём: какие требования
 * вакансии реально встречаются в резюме (resumeMatch), и чего в резюме нет.
 *
 * Два правила, которые нельзя нарушать:
 *   1. В письмо попадают только навыки из `matched` — то, что словари нашли в
 *      резюме теми же словами. Назвать навык, которого там нет, значит написать
 *      неправду про человека.
 *   2. Пробелы называется вслух, а не замалчиваются. Письмо без «этого у меня
 *      нет» выглядит как рассылка, а человек узнаёт в нём себя только когда
 *      видит границы своего опыта.
 */

/** Сколько навыков упоминаем: дальше письмо превращается в перечисление. */
const MAX_MATCHED_IN_LETTER = 4;
/** Сколько пробелов называем: два — это честность, пять — отговаривание. */
const MAX_GAPS_IN_LETTER = 2;

export type VacancyDraft = {
  text: string;
  /** Навыки вакансии, названные в письме. */
  matched: string[];
  /** Пробелы, названные в письме. */
  missing: string[];
  coverage: number;
};

export type DraftSkipReason = 'no-vacancy-text' | 'no-resume' | 'no-overlap';

export type DraftOutcome =
  | { ok: true; draft: VacancyDraft }
  | { ok: false; reason: DraftSkipReason };

/** По полям, а не по `about`: у части источников описания нет, а требования есть. */
export function vacancyText(vacancy: Vacancy): string {
  return [vacancy.title, vacancy.category, vacancy.about, ...vacancy.requirements]
    .filter((part) => typeof part === 'string' && part.trim())
    .join('\n');
}

/**
 * Результат, а не цифра вообще.
 *
 * «Английский B2» — тоже строка с цифрой, но это уровень языка, а не сделанная
 * работа. Результат выглядит как число с единицей или кратностью: 270+ тестов,
 * +30% покрытия, регресс с 4 часов до 30 минут.
 */
const RESULT_NUMBER = /\d{2,}|\d+\s*%|в\s+\d+\s+раза|\d+\s+час/i;

/**
 * Строка резюме с результатом, ближе всего к требованиям вакансии.
 *
 * Строки фильтруются, а не берутся дословно: маркер списка (`•`, `-`) не должен
 * попасть в письмо, а строка длиннее 260 символов — это уже абзац, который
 * перечитывают рекрутеры, а не первая фраза письма.
 *
 * Выбор по пересечению с навыками вакансии, а не «первая подходящая»: иначе все
 * письма одного человека начинались бы с одной и той же фразы, и рекрутер
 * видел бы рассылку там, где должен видеть отклик на свою вакансию.
 */
function achievementLine(content: string, want: readonly string[]): string | null {
  const candidates = (content ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s•*\-–—]+/, '').trim())
    .filter((l) => RESULT_NUMBER.test(l) && l.length > 25 && l.length < 260);
  if (candidates.length === 0) return null;

  const needles = want.map((w) => w.toLowerCase()).filter((w) => w.length > 1);
  const score = (line: string) => {
    const lower = line.toLowerCase();
    return needles.reduce((acc, w) => acc + (lower.includes(w) ? 1 : 0), 0);
  };
  let best = candidates[0];
  for (const line of candidates.slice(1)) {
    if (score(line) > score(best)) best = line;
  }
  return /[.!?]$/.test(best) ? best : `${best}.`;
}

/**
 * Дубли одной и той же строки словаря.
 *
 * Алиасы пересекаются: «postgresql» записан и в навык PostgreSQL, и в навык
 * SQL, поэтому резюме с PostgreSQL даёт в списке «PostgreSQL, SQL» — человек
 * видит перечисление дубликатов там, где один навык. Остаётся более длинное
 * название: оно конкретнее.
 */
function dropSubsumed(labels: string[]): string[] {
  return labels.filter(
    (label) =>
      !labels.some(
        (other) => other !== label && other.toLowerCase().includes(label.toLowerCase()),
      ),
  );
}

/**
 * Черновик для одной вакансии по одному резюме.
 *
 * `no-overlap` — не ошибка, а отказ писать: если пересечения нет, письмо будет
 * набором фраз про другую работу. Такой черновик лучше не создавать вовсе,
 * чем создать и отправить его рекрутеру.
 *
 * `others` — остальные резюме того же человека. Пробел объявляется только если
 * навыка нет ни в одном из них: сказать «LLM у меня нет» человеку с резюме
 * ML-инженера — значит соврать про него ради точности одного файла.
 */
export function draftForVacancy(
  vacancy: Vacancy,
  resume: ResumeTarget | null,
  others: readonly ResumeTarget[] = [],
): DraftOutcome {
  const text = vacancyText(vacancy);
  if (text.replace(/\s+/g, '').length < 40) return { ok: false, reason: 'no-vacancy-text' };
  if (!resume) return { ok: false, reason: 'no-resume' };

  const match = resumeMatch(`${resume.title}\n${resume.content}`, text);
  if (match.matched.length === 0) return { ok: false, reason: 'no-overlap' };

  const coveredElsewhere = new Set(
    others
      .filter((other) => other.id !== resume.id)
      .flatMap((other) => resumeMatch(`${other.title}\n${other.content}`, text).matched),
  );
  const gaps = match.missing.filter(
    (item) => ![...coveredElsewhere].some((o) => o.label.toLowerCase() === item.label.toLowerCase()),
  );

  const matched = dropSubsumed(match.matched.map((item) => item.label)).slice(0, MAX_MATCHED_IN_LETTER);
  const missing = dropSubsumed(gaps.map((item) => item.label)).slice(0, MAX_GAPS_IN_LETTER);
  const achievement = achievementLine(resume.content, match.matched.map((item) => item.label));
  /* Точка в конце заголовка — часть названия вакансии; в кавычках она даёт «...».» */
  const title = vacancy.title.trim().replace(/[.,;:\s]+$/, '');
  const where = vacancy.company.trim()
    ? `«${title}» в компании ${vacancy.company.trim()}`
    : `«${title}»`;

  const body = [
    `Откликаюсь на ${where}. Из того, что вы написали, у меня есть: ${matched.join(', ')}.`,
    achievement ? `Что уже сделано: ${achievement}` : null,
    missing.length > 0
      ? `Не замалчиваю: ${missing.join(', ')} — такого опыта в моих проектах нет. Если это важно, готов обсудить, как закрою.`
      : null,
    'Готов показать код и обсудить задачи.',
  ].filter((line): line is string => line !== null);

  return {
    ok: true,
    draft: {
      text: ['Здравствуйте!', '', ...body].join('\n'),
      matched,
      missing,
      coverage: match.coverage,
    },
  };
}
