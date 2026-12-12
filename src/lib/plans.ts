import type { User } from './db';
import { catalogItem } from './payments/catalog';
import { isPublisherCheckout } from './publisher';

export type PlanId =
  | 'none'
  | 'trial'
  | 'start'
  | 'start-7'
  | 'start-14'
  | 'pro'
  | 'pro-7'
  | 'pro-14'
  | 'expert'
  | 'expert-7'
  | 'expert-14'
  | 'beta_life';

export const PLAN_NAMES: Record<string, string> = {
  none: 'Нет тарифа',
  trial: 'Пробный (24 часа)',
  start: 'Старт',
  pro: 'Про',
  expert: 'Эксперт',
  beta_life: 'Навсегда (бета)',
};

/**
 * Базовый тариф без суффикса периода: 'start-7' → 'start'.
 *
 * Периоды живут в users.plan (их пишет выдача прав), а лимиты, витрина и
 * привилегии определены на базовых тарифах. Без нормализации 'start-7'
 * падал бы в default-ветки: ноль откликов вместо пятидесяти.
 */
export function basePlanOf(plan: string): string {
  const m = /^(.*)-(7|14|30)$/.exec(plan);
  if (m && PLAN_NAMES[m[1]!] !== undefined) return m[1]!;
  return plan;
}

/**
 * Топ-тариф: Эксперт и вечная бета с лимитами Эксперта.
 *
 * Здесь живут привилегии без лимитов — AI-first упаковка резюме и подобные:
 * квота считается не на запрос, а на тариф. Новый «безлимит» добавляется
 * сюда, а не размазывается проверками `plan === 'expert'` по роутам.
 */
export function isTopPlan(plan: string): boolean {
  const base = basePlanOf(plan);
  return base === 'expert' || base === 'beta_life';
}

/**
 * Дневной потолок откликов для создателя.
 *
 * Не Infinity: число участвует в ответах API («Достигнут дневной лимит (N)»)
 * и в JSON, а бесконечность сериализуется в null. 1000 в разы выше самого
 * щедрого тарифа и при этом остаётся предохранителем от случайной гонки
 * автоотклика — против площадки это не «безлимит», а разумный максимум дня.
 */
export const OWNER_DAILY_LIMIT = 1000;

/** Объект, по которому считаются права: полный User или его плановая часть. */
type OwnerIdentity = Partial<Pick<User, 'role' | 'email' | 'email_verified'>>;
export type PlanSubject = Pick<User, 'plan' | 'plan_expires_at'> & OwnerIdentity;

/**
 * Создатель сервиса.
 *
 * Роль живёт в users.role, а не в users.plan. На форке та же роль ничего не
 * даёт: origin там другой, и доступ только по подписке. Оригинал — репозиторий
 * ssrjkk/ezzoffer.
 */
export function isOwner(user?: OwnerIdentity | null): boolean {
  if (user?.role !== 'owner' || !isPublisherCheckout()) return false;
  const configuredEmail = (process.env.OWNER_EMAIL ?? '').trim().toLowerCase();
  if (!configuredEmail) return process.env.EZOFFER_REQUIRE_OWNER_EMAIL !== '1';
  return Boolean(user.email_verified) && user.email?.trim().toLowerCase() === configuredEmail;
}

/** Дневной лимит откликов: у создателя — свой потолок, иначе лимит тарифа. */
export function dailyLimitFor(user?: PlanSubject | null): number {
  if (isOwner(user)) return OWNER_DAILY_LIMIT;
  return planDailyLimit(user?.plan ?? 'none');
}

/** Лимит резюме (0 = не ограничено). Создатель не ограничен. */
export function resumeLimitFor(user?: PlanSubject | null): number {
  if (isOwner(user)) return 0;
  return planResumeLimit(user?.plan ?? 'none');
}

/** Топ-привилегии без лимитов: Эксперт, вечная бета и создатель. */
export function hasTopAccess(user?: PlanSubject | null): boolean {
  return isOwner(user) || isTopPlan(user?.plan ?? 'none');
}

/**
 * Бессрочность прав: вечный тариф из каталога или роль создателя.
 *
 * Нужно интерфейсу, а не гейту: «осталось 0 дн.» рядом с «вечный доступ»
 * читается как поломка. Без общей функции три места кабинета повторяли бы
 * `catalogItem(...)?.permanent` и забывали про роль.
 */
export function isPermanentFor(user?: PlanSubject | null): boolean {
  if (isOwner(user)) return true;
  return Boolean(user && catalogItem(user.plan)?.permanent);
}

export function planDailyLimit(plan: string): number {
  switch (basePlanOf(plan)) {
    case 'trial':
    case 'start':
      return 50;
    case 'pro':
      return 100;
    case 'beta_life':
    case 'expert':
      return 250;
    default:
      return 0;
  }
}

/**
 * Число резюме, доступных по тарифу. 0 = не ограничено.
 *
 * Значения — те же, что в каталоге тарифов (payments/catalog.ts): расхождение
 * когда-то показывало человеку «5 резюме» на витрине и резало на первом.
 * Источник правды для enforcement — эта функция, витрина обязана повторять
 * её числа, а не наоборот.
 */
export function planResumeLimit(plan: string): number {
  switch (basePlanOf(plan)) {
    case 'start':
      return 5;
    case 'pro':
      return 20;
    case 'trial':
    case 'beta_life':
    case 'expert':
      return 0;
    default:
      return 0;
  }
}

/*
 * Активен ли тариф.
 *
 * Раньше проверялся только срок — `plan_expires_at > now`. Оплаченный
 * `beta_life` ставит expires_at в NULL («вечно» — см. entitlements.grant), и
 * Boolean(null && ...) давал false. Человек платил за «навсегда», вебхук
 * честно писал plan = "beta_life", а автоотклик его пропускал: тариф
 * неактивен. Оплата без сервиса — самая дорогая поломка в этом файле.
 *
 * Постоянство читается из каталога, а не захардкожено: какой тариф вечный —
 * решает каталог, plans только спрашивает. Зависимость в сторону лёгкого
 * модуля (массив + типы, без БД), цикла с payments нет — тот plans не
 * импортирует.
 *
 * Создатель активен всегда и при plan = 'none': его доступ — не тарифная
 * льгота, поэтому проверка роли стоит до платёжной логики.
 */
export function isPlanActive(user: PlanSubject | undefined): boolean {
  if (!user) return false;
  if (isOwner(user)) return true;
  const item = catalogItem(user.plan);
  if (item?.permanent) return true;
  const knownPlan = item || user.plan === 'trial' ||
    ['start-30', 'pro-30', 'expert-30'].includes(user.plan);
  return Boolean(knownPlan && user.plan_expires_at && user.plan_expires_at > Date.now());
}

export function planLabel(user: (Pick<User, 'plan'> & OwnerIdentity) | undefined): string {
  if (isOwner(user)) return 'Создатель · вечный доступ';
  const plan = user?.plan ?? 'none';
  if (PLAN_NAMES[plan] !== undefined) return PLAN_NAMES[plan]!;
  // Периодный тариф без собственной подписи: «Старт (7 дн.)».
  const base = basePlanOf(plan);
  if (base !== plan && PLAN_NAMES[base] !== undefined) {
    const days = plan.slice(base.length + 1);
    return `${PLAN_NAMES[base]} (${days} дн.)`;
  }
  return plan;
}

export function planExpiresInMs(user: Pick<User, 'plan_expires_at'> | undefined): number {
  if (!user?.plan_expires_at) return 0;
  return Math.max(0, user.plan_expires_at - Date.now());
}

export function daysLeft(user: Pick<User, 'plan_expires_at'> | undefined): number {
  return Math.ceil(planExpiresInMs(user) / (24 * 60 * 60 * 1000));
}
