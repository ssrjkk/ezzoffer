import { db } from './db';
import { workEndHour, workStartHour } from './config';
import { browserAppliesFor } from './hh-browser';
import { isHhConnected } from './hh-oauth';
import { isOwner, isPlanActive, planLabel } from './plans';

export type ArmResult = {
  ok: boolean;
  started: boolean;
  message: string;
};

type ArmUser = {
  id: number;
  role: 'user' | 'owner';
  email: string;
  email_verified: number;
  mode: string;
  plan: string;
  plan_expires_at: number | null;
  hh_token: string | null;
  hh_token_expires_at: number | null;
  hh_refresh_token: string | null;
  hh_resume_id: string | null;
};

function mskHour(now = Date.now()): number {
  const hour = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Moscow',
    hour: 'numeric',
    hourCycle: 'h23',
  })
    .formatToParts(new Date(now))
    .find((part) => part.type === 'hour')?.value;
  return Number(hour ?? '0');
}

function withinWorkHours(now = Date.now()): boolean {
  const hour = mskHour(now);
  const start = workStartHour();
  const end = workEndHour();
  if (start === end) return true;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

/**
 * Одна кнопка «Запустить».
 *
 * Снимает паузу, включает живой режим, если сессия hh уже есть, и поднимает
 * последний поиск, если все выключены. Прогон стартует сразу, а не на
 * следующем тике планировщика. Поиск и сессию hh эта кнопка не выдумывает:
 * их задают один раз.
 */
export function armAutoApply(userId: number, opts?: { kick?: boolean }): ArmResult {
  const user = db
    .prepare(
      `SELECT id, role, email, email_verified, mode, plan, plan_expires_at, hh_token, hh_token_expires_at,
              hh_refresh_token, hh_resume_id
       FROM users WHERE id = ?`,
    )
    .get(userId) as ArmUser | undefined;
  if (!user) return { ok: false, started: false, message: 'Аккаунт не найден.' };

  const stop = db
    .prepare(
      'SELECT autoapply_blocked_until, autoapply_block_reason FROM users WHERE id = ?',
    )
    .get(userId) as { autoapply_blocked_until: number; autoapply_block_reason: string } | undefined;
  if ((stop?.autoapply_blocked_until ?? 0) > Date.now()) {
    return {
      ok: false,
      started: false,
      message: [
        'Пока нельзя запустить.',
        stop?.autoapply_block_reason || 'hh.ru ограничил доступ к аккаунту.',
        'Отклики пойдут сами, когда ограничение снимется. Снять его можно только на hh.ru.',
      ].join('\n'),
    };
  }

  if (!isPlanActive(user)) {
    return {
      ok: false,
      started: false,
      message: `Тариф «${planLabel(user)}» истёк — сначала продлите его в кабинете.`,
    };
  }

  const connected =
    isHhConnected(user) ||
    browserAppliesFor(user) ||
    Boolean(user.hh_token?.trim() || user.hh_resume_id?.trim());
  if (!connected) {
    return {
      ok: false,
      started: false,
      message:
        'Нет сессии hh. Один раз войдите командой npm run hh:login на компьютере, где запущен сервис, и запишите id резюме в HH_BROWSER_RESUME_ID.',
    };
  }

  db.prepare(`UPDATE users SET mode = 'live', autoapply_paused = 0 WHERE id = ?`).run(userId);

  const searches = db
    .prepare(
      'SELECT id, title, active FROM searches WHERE user_id = ? ORDER BY created_at DESC',
    )
    .all(userId) as { id: number; title: string; active: number }[];
  if (searches.length === 0) {
    return {
      ok: false,
      started: false,
      message:
        'Живой режим включён, но поиска ещё нет. Один раз создайте его в разделе «Вакансии» — дальше хватит этой кнопки.',
    };
  }

  const active = searches.filter((s) => s.active);
  let title = active[0]?.title ?? searches[0]!.title;
  if (active.length === 0) {
    const latest = searches[0]!;
    db.prepare('UPDATE searches SET active = 1, started_at = ? WHERE id = ?').run(Date.now(), latest.id);
    title = latest.title;
  }

  const started = opts?.kick === false ? false : kickAutoApply();
  if (!withinWorkHours()) {
    return {
      ok: true,
      started: false,
      message: `Автоотклики включены, поиск «${title}» в очереди. Сейчас тихие часы — отправка начнётся в ${workStartHour()}:00 по Москве.`,
    };
  }
  return {
    ok: true,
    started,
    message: started
      ? `Автоотклики запущены. Поиск «${title}». Первые отклики пойдут в ближайшие минуты, с паузами.`
      : `Автоотклики уже идут. Поиск «${title}».`,
  };
}

/** На старте процесса сам включает отклики владельца. Пауза, поставленная вручную, не снимается. */
export function ensureOwnerArmed(): string | null {
  if (process.env.AUTO_START === '0') return null;
  const candidates = db
    .prepare(
      `SELECT id, role, email, email_verified, autoapply_paused FROM users WHERE role = 'owner' ORDER BY id`,
    )
    .all() as Array<Pick<ArmUser, 'id' | 'role' | 'email' | 'email_verified'> & { autoapply_paused: number }>;
  const owner = candidates.find(isOwner);
  if (!owner || owner.autoapply_paused) return null;
  const result = armAutoApply(owner.id, { kick: false });
  return result.message;
}
export function kickAutoApply(): boolean {
  if (process.env.EZOFFER_DB_PATH === ':memory:') return true;
  void (async () => {
    const { tryLockSession, APPLY_LOCK_KEY } = await import('./scheduler');
    const { runAutoApply } = await import('./autoapply');
    const { saveLastRun } = await import('./autoapply-store');
    const { logError } = await import('./logger');
    const session = tryLockSession(db, APPLY_LOCK_KEY, Date.now());
    if (!session) return;
    try {
      saveLastRun(await runAutoApply({ heartbeat: () => session.heartbeat() }));
    } catch (err) {
      logError('autoapply:arm', err instanceof Error ? err : new Error(String(err)));
    } finally {
      session.release();
    }
  })();
  return true;
}
