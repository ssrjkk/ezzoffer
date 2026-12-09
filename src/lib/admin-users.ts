import { randomBytes } from 'node:crypto';
import { db, getUserByEmail, getUserById, type User } from './db';
import { CATALOG, catalogItem } from './payments/catalog';
import { grant, revoke, syncUserPlan } from './payments/entitlements';
import type { VerifiedEvent } from './payments/types';

/**
 * Ручное управление аккаунтами создателем сервиса.
 *
 * Тариф выдаётся тем же grant, что и оплата: витрина users.plan пересобирается
 * из entitlements, и прямой UPDATE plan затёрся бы ближайшим вебхуком.
 * Провайдер «admin» отличает ручную выдачу от денег: сумма пишется как цена
 * каталога, но платёжного события снаружи нет.
 */

export type AdminPlanOption = {
  id: string;
  title: string;
  days: number;
  permanent: boolean;
};

export type AdminUserView = {
  id: number;
  email: string;
  name: string;
  plan: string;
  planExpiresAt: number | null;
  role: User['role'];
  mode: User['mode'];
  emailVerified: boolean;
  telegramLinked: boolean;
  autoapplyPaused: boolean;
  blockedUntil: number;
  blockReason: string;
  createdAt: number;
  city: string;
  salary: number | null;
};

export type AdminEntitlement = {
  paymentId: number;
  planId: string;
  provider: string;
  externalId: string;
  expiresAt: number | null;
  createdAt: number;
};

const LIST_CAP = 100;

export function adminPlanOptions(): AdminPlanOption[] {
  return CATALOG.map((item) => ({
    id: item.id,
    title: item.title,
    days: item.days,
    permanent: item.permanent,
  }));
}

function viewOf(row: {
  id: number;
  email: string;
  name: string;
  plan: string;
  plan_expires_at: number | null;
  role: User['role'];
  mode: User['mode'];
  email_verified: number;
  telegram_linked: number;
  autoapply_paused: number;
  autoapply_blocked_until: number;
  autoapply_block_reason: string;
  created_at: number;
  city_preference: string;
  salary_expectation: number | null;
}): AdminUserView {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    plan: row.plan,
    planExpiresAt: row.plan_expires_at,
    role: row.role,
    mode: row.mode,
    emailVerified: row.email_verified === 1,
    telegramLinked: row.telegram_linked === 1,
    autoapplyPaused: row.autoapply_paused === 1,
    blockedUntil: row.autoapply_blocked_until,
    blockReason: row.autoapply_block_reason,
    createdAt: row.created_at,
    city: row.city_preference,
    salary: row.salary_expectation,
  };
}

const VIEW_SQL = `
  SELECT id, email, name, plan, plan_expires_at, role, mode, email_verified,
    CASE WHEN telegram_chat_id IS NOT NULL AND telegram_chat_id != '' THEN 1 ELSE 0 END AS telegram_linked,
    autoapply_paused, autoapply_blocked_until, autoapply_block_reason,
    created_at, city_preference, salary_expectation
  FROM users
`;

export function listAdminUsers(rawQuery: string, rawLimit = 50): AdminUserView[] {
  const q = rawQuery.trim().slice(0, 120);
  const limit = Math.min(LIST_CAP, Math.max(1, Math.floor(rawLimit) || 50));
  if (!q) {
    return (
      db.prepare(`${VIEW_SQL} ORDER BY id DESC LIMIT ?`).all(limit) as Parameters<typeof viewOf>[0][]
    ).map(viewOf);
  }
  const like = `%${q.replace(/[%_]/g, '')}%`;
  return (
    db
      .prepare(
        `${VIEW_SQL}
         WHERE email LIKE ? OR name LIKE ? OR CAST(id AS TEXT) = ?
         ORDER BY id DESC LIMIT ?`,
      )
      .all(like, like, q, limit) as Parameters<typeof viewOf>[0][]
  ).map(viewOf);
}

export function adminUserById(id: number): AdminUserView | undefined {
  const row = db.prepare(`${VIEW_SQL} WHERE id = ?`).get(id) as Parameters<typeof viewOf>[0] | undefined;
  return row ? viewOf(row) : undefined;
}

export function listEntitlements(userId: number): AdminEntitlement[] {
  return db
    .prepare(
      `SELECT e.source_payment_id AS paymentId, e.plan_id AS planId, p.provider AS provider,
              p.external_id AS externalId, e.expires_at AS expiresAt, e.created_at AS createdAt
       FROM entitlements e
       JOIN payments p ON p.id = e.source_payment_id
       WHERE e.user_id = ?
       ORDER BY e.id DESC
       LIMIT 20`,
    )
    .all(userId) as AdminEntitlement[];
}

export function grantPlanToUser(userId: number, planId: string): { ok: true } | { ok: false; error: string } {
  const item = catalogItem(planId);
  if (!item) return { ok: false, error: 'Неизвестный тариф' };
  if (!getUserById(userId)) return { ok: false, error: 'Пользователь не найден' };
  const event: VerifiedEvent = {
    externalId: `adm-${userId}-${Date.now()}-${randomBytes(4).toString('hex')}`,
    userId,
    planId: item.id,
    amountRub: item.priceRub,
    method: 'admin',
    paidAt: Date.now(),
    kind: 'paid',
  };
  if (!grant(event)) return { ok: false, error: 'Не удалось выдать тариф' };
  return { ok: true };
}

export function grantPlanByEmail(
  email: string,
  planId: string,
): { ok: true; user: AdminUserView } | { ok: false; error: string } {
  const user = getUserByEmail(email);
  if (!user) return { ok: false, error: 'Пользователь с такой почтой не найден' };
  const granted = grantPlanToUser(user.id, planId);
  if (!granted.ok) return granted;
  const view = adminUserById(user.id);
  if (!view) return { ok: false, error: 'Пользователь не найден' };
  return { ok: true, user: view };
}

/** Закрывает все живые права и пробник. Журнал payments не удаляется. */
export function clearUserPlan(userId: number): { ok: true } | { ok: false; error: string } {
  if (!getUserById(userId)) return { ok: false, error: 'Пользователь не найден' };
  const now = Date.now();
  db.prepare(
    `UPDATE entitlements SET expires_at = ?
     WHERE user_id = ? AND (expires_at IS NULL OR expires_at > ?)`,
  ).run(now, userId, now);
  db.prepare('UPDATE users SET trial_started_at = NULL WHERE id = ? /* user_id */').run(userId);
  syncUserPlan(userId);
  return { ok: true };
}

export function clearPlanByEmail(email: string): { ok: true; user: AdminUserView } | { ok: false; error: string } {
  const user = getUserByEmail(email);
  if (!user) return { ok: false, error: 'Пользователь с такой почтой не найден' };
  const cleared = clearUserPlan(user.id);
  if (!cleared.ok) return cleared;
  const view = adminUserById(user.id);
  if (!view) return { ok: false, error: 'Пользователь не найден' };
  return { ok: true, user: view };
}

export function revokeUserPayment(
  userId: number,
  paymentId: number,
): { ok: true } | { ok: false; error: string } {
  const row = db
    .prepare(
      'SELECT provider, external_id, plan_id FROM payments WHERE id = ? AND user_id = ?',
    )
    .get(paymentId, userId) as { provider: string; external_id: string; plan_id: string } | undefined;
  if (!row) return { ok: false, error: 'Платёж не найден' };
  const event: VerifiedEvent = {
    externalId: row.external_id,
    userId,
    planId: row.plan_id,
    amountRub: 0,
    method: row.provider,
    paidAt: Date.now(),
    kind: 'refunded',
  };
  if (!revoke(event)) return { ok: false, error: 'Права по этому платежу уже закрыты' };
  return { ok: true };
}

export type AdminPatch = {
  name?: string;
  email?: string;
  mode?: User['mode'];
  emailVerified?: boolean;
  autoapplyPaused?: boolean;
  clearBlock?: boolean;
  unlinkTelegram?: boolean;
  city?: string;
  salary?: number | null;
  role?: User['role'];
  grantPlan?: string;
  clearPlan?: boolean;
  revokePaymentId?: number;
};

/**
 * Меняет поля аккаунта, которые и так живут в users, плюс тариф.
 *
 * actorId — кто нажимает. Снять роль создателя с самого себя нельзя:
 * иначе единственный вход в панель закрывается одним кликом.
 */
export function patchAdminUser(
  actorId: number,
  userId: number,
  patch: AdminPatch,
): { ok: true; user: AdminUserView } | { ok: false; error: string } {
  const current = getUserById(userId);
  if (!current) return { ok: false, error: 'Пользователь не найден' };

  if (patch.role !== undefined) {
    if (patch.role !== 'user' && patch.role !== 'owner') {
      return { ok: false, error: 'Роль может быть только user или owner' };
    }
    if (patch.role === 'user' && userId === actorId) {
      return { ok: false, error: 'Нельзя снять роль создателя с себя' };
    }
    if (patch.role === 'owner' && current.email_verified !== 1 && patch.emailVerified !== true) {
      return { ok: false, error: 'Роль создателя только у подтверждённой почты' };
    }
    db.prepare('UPDATE users SET role = ? WHERE id = ? /* user_id */').run(patch.role, userId);
  }

  if (patch.name !== undefined) {
    const name = patch.name.trim();
    if (!name || name.length > 60) return { ok: false, error: 'Имя: от 1 до 60 символов' };
    db.prepare('UPDATE users SET name = ? WHERE id = ? /* user_id */').run(name, userId);
  }

  if (patch.email !== undefined) {
    const email = patch.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
      return { ok: false, error: 'Некорректная почта' };
    }
    const taken = getUserByEmail(email);
    if (taken && taken.id !== userId) return { ok: false, error: 'Такая почта уже занята' };
    db.prepare('UPDATE users SET email = ? WHERE id = ? /* user_id */').run(email, userId);
  }

  if (patch.mode !== undefined) {
    if (patch.mode !== 'demo' && patch.mode !== 'live') {
      return { ok: false, error: 'Режим: demo или live' };
    }
    db.prepare('UPDATE users SET mode = ? WHERE id = ? /* user_id */').run(patch.mode, userId);
  }

  if (patch.emailVerified !== undefined) {
    db.prepare('UPDATE users SET email_verified = ? WHERE id = ? /* user_id */').run(
      patch.emailVerified ? 1 : 0,
      userId,
    );
  }

  if (patch.autoapplyPaused !== undefined) {
    db.prepare('UPDATE users SET autoapply_paused = ? WHERE id = ? /* user_id */').run(
      patch.autoapplyPaused ? 1 : 0,
      userId,
    );
  }

  if (patch.clearBlock) {
    db.prepare(
      `UPDATE users SET autoapply_blocked_until = 0, autoapply_block_reason = ''
       WHERE id = ? /* user_id */`,
    ).run(userId);
  }

  if (patch.unlinkTelegram) {
    db.prepare('UPDATE users SET telegram_chat_id = NULL WHERE id = ? /* user_id */').run(userId);
  }

  if (patch.city !== undefined) {
    const city = patch.city.trim();
    if (city.length > 80) return { ok: false, error: 'Город: до 80 символов' };
    db.prepare('UPDATE users SET city_preference = ? WHERE id = ? /* user_id */').run(city, userId);
  }

  if (patch.salary !== undefined) {
    if (patch.salary === null) {
      db.prepare('UPDATE users SET salary_expectation = NULL WHERE id = ? /* user_id */').run(userId);
    } else if (
      typeof patch.salary !== 'number' ||
      !Number.isFinite(patch.salary) ||
      patch.salary < 0 ||
      patch.salary > 100_000_000
    ) {
      return { ok: false, error: 'Зарплата: число от 0 до 100 000 000' };
    } else {
      db.prepare('UPDATE users SET salary_expectation = ? WHERE id = ? /* user_id */').run(
        Math.round(patch.salary),
        userId,
      );
    }
  }

  if (patch.clearPlan) {
    const cleared = clearUserPlan(userId);
    if (!cleared.ok) return cleared;
  }

  if (patch.grantPlan) {
    const granted = grantPlanToUser(userId, patch.grantPlan);
    if (!granted.ok) return granted;
  }

  if (patch.revokePaymentId !== undefined) {
    if (!Number.isInteger(patch.revokePaymentId) || patch.revokePaymentId <= 0) {
      return { ok: false, error: 'Некорректный платёж' };
    }
    const revoked = revokeUserPayment(userId, patch.revokePaymentId);
    if (!revoked.ok) return revoked;
  }

  const view = adminUserById(userId);
  if (!view) return { ok: false, error: 'Пользователь не найден' };
  return { ok: true, user: view };
}
