'use client';

import { useState } from 'react';
import { StatusMessage } from '@/components/dashboard/ui';

type PlanOption = { id: string; title: string; days: number; permanent: boolean };

type AdminUser = {
  id: number;
  email: string;
  name: string;
  plan: string;
  planExpiresAt: number | null;
  role: 'user' | 'owner';
  mode: 'demo' | 'live';
  emailVerified: boolean;
  telegramLinked: boolean;
  autoapplyPaused: boolean;
  blockedUntil: number;
  blockReason: string;
  createdAt: number;
  city: string;
  salary: number | null;
};

type Entitlement = {
  paymentId: number;
  planId: string;
  provider: string;
  expiresAt: number | null;
};

function fmt(at: number | null): string {
  if (!at) return 'без срока';
  return new Date(at).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
}

export function AdminPanel({
  selfId,
  initialUsers,
  plans,
}: {
  selfId: number;
  initialUsers: AdminUser[];
  plans: PlanOption[];
}) {
  const [q, setQ] = useState('');
  const [users, setUsers] = useState<AdminUser[]>(initialUsers);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busyId, setBusyId] = useState<number | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [rights, setRights] = useState<Entitlement[]>([]);

  async function load(query: string) {
    setError('');
    const res = await fetch(`/api/admin/users?q=${encodeURIComponent(query)}`, { cache: 'no-store' });
    const body = (await res.json()) as { users?: AdminUser[]; error?: string };
    if (!res.ok) {
      setError(body.error || 'Не удалось загрузить список');
      return;
    }
    setUsers(body.users ?? []);
  }

  async function save(id: number, patch: Record<string, unknown>, okText: string) {
    setBusyId(id);
    setError('');
    setNote('');
    try {
      const res = await fetch(`/api/admin/users/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const body = (await res.json()) as { user?: AdminUser; entitlements?: Entitlement[]; error?: string };
      if (!res.ok || !body.user) {
        setError(body.error || 'Не сохранилось');
        return;
      }
      setUsers((prev) => prev.map((u) => (u.id === id ? body.user! : u)));
      if (openId === id) setRights(body.entitlements ?? []);
      setNote(okText);
    } finally {
      setBusyId(null);
    }
  }

  async function openRights(id: number) {
    setOpenId(id);
    setRights([]);
    const res = await fetch(`/api/admin/users/${id}`, { cache: 'no-store' });
    const body = (await res.json()) as { entitlements?: Entitlement[]; error?: string };
    if (!res.ok) {
      setError(body.error || 'Не удалось прочитать права');
      return;
    }
    setRights(body.entitlements ?? []);
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-serif text-2xl leading-snug text-ink">Админ-панель</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted">
          Выдача тарифа пишется как право доступа, а не как правка витрины: оплата и возврат его не
          затрут. Пароли, cookies и токены hh отсюда не читаются и не меняются.
        </p>
      </div>

      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void load(q);
        }}
      >
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Почта, имя или id"
          className="min-w-0 flex-1 border border-line bg-surface px-3 py-2 text-sm text-ink"
        />
        <button type="submit" className="border border-ink px-4 py-2 text-sm font-semibold text-ink">
          Найти
        </button>
      </form>

      <StatusMessage tone={error ? 'error' : 'success'}>{error || note}</StatusMessage>

      <div className="space-y-4">
        {users.length === 0 && <p className="text-sm text-muted">Никого не нашли.</p>}
        {users.map((user) => (
          <UserCard
            key={`${user.id}:${user.email}:${user.name}:${user.city}:${user.salary ?? ''}:${user.plan}:${user.mode}:${user.role}`}
            user={user}
            plans={plans}
            self={user.id === selfId}
            busy={busyId === user.id}
            open={openId === user.id}
            rights={openId === user.id ? rights : []}
            onSave={save}
            onOpen={() => void openRights(user.id)}
          />
        ))}
      </div>
    </div>
  );
}

function UserCard({
  user,
  plans,
  self,
  busy,
  open,
  rights,
  onSave,
  onOpen,
}: {
  user: AdminUser;
  plans: PlanOption[];
  self: boolean;
  busy: boolean;
  open: boolean;
  rights: Entitlement[];
  onSave: (id: number, patch: Record<string, unknown>, okText: string) => Promise<void>;
  onOpen: () => void;
}) {
  const [plan, setPlan] = useState(plans[0]?.id ?? 'pro');
  const [name, setName] = useState(user.name);
  const [email, setEmail] = useState(user.email);
  const [city, setCity] = useState(user.city);
  const [salary, setSalary] = useState(user.salary === null ? '' : String(user.salary));

  return (
    <article className="border border-line bg-surface p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="font-serif text-lg text-ink">
            {user.name || 'Без имени'}{' '}
            <span className="font-mono text-xs text-muted">#{user.id}</span>
          </h2>
          <p className="font-mono text-xs text-muted">{user.email}</p>
        </div>
        <p className="text-sm text-ink">
          {user.role === 'owner' ? 'Создатель' : 'Пользователь'} · {user.plan} ·{' '}
          {user.planExpiresAt ? fmt(user.planExpiresAt) : 'срок не задан'} ·{' '}
          {user.mode === 'live' ? 'живой' : 'демо'}
          {user.telegramLinked ? ' · TG' : ''}
          {user.emailVerified ? '' : ' · почта не подтверждена'}
          {user.autoapplyPaused ? ' · пауза' : ''}
        </p>
      </div>
      {user.blockedUntil > 0 && (
        <p className="mt-2 text-sm text-danger">
          Блок автоотклика до {fmt(user.blockedUntil)}
          {user.blockReason ? `: ${user.blockReason}` : ''}
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-end gap-2">
        <label className="text-xs text-muted">
          Тариф
          <select
            value={plan}
            onChange={(e) => setPlan(e.target.value)}
            className="mt-1 block border border-line bg-paper px-2 py-2 text-sm text-ink"
          >
            {plans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title} ({p.id})
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          disabled={busy}
          onClick={() => void onSave(user.id, { grantPlan: plan }, `Тариф ${plan} выдан`)}
          className="border border-ink px-3 py-2 text-sm font-semibold text-ink disabled:opacity-50"
        >
          Выдать
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void onSave(user.id, { clearPlan: true }, 'Тариф снят')}
          className="border border-line px-3 py-2 text-sm text-muted"
        >
          Снять тариф
        </button>
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <label className="text-xs text-muted">
          Имя
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="mt-1 block w-full border border-line bg-paper px-2 py-2 text-sm text-ink"
          />
        </label>
        <label className="text-xs text-muted">
          Почта
          <input
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="mt-1 block w-full border border-line bg-paper px-2 py-2 text-sm text-ink"
          />
        </label>
        <label className="text-xs text-muted">
          Город
          <input
            value={city}
            onChange={(e) => setCity(e.target.value)}
            className="mt-1 block w-full border border-line bg-paper px-2 py-2 text-sm text-ink"
          />
        </label>
        <label className="text-xs text-muted">
          Зарплата, ₽
          <input
            value={salary}
            onChange={(e) => setSalary(e.target.value)}
            inputMode="numeric"
            className="mt-1 block w-full border border-line bg-paper px-2 py-2 text-sm text-ink"
          />
        </label>
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void onSave(
              user.id,
              {
                name,
                email,
                city,
                salary: salary.trim() === '' ? null : Number(salary.replace(/\s/g, '')),
              },
              'Профиль сохранён',
            )
          }
          className="border border-ink px-3 py-2 text-sm font-semibold text-ink disabled:opacity-50"
        >
          Сохранить профиль
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void onSave(
              user.id,
              { mode: user.mode === 'live' ? 'demo' : 'live' },
              user.mode === 'live' ? 'Включён демо-режим' : 'Включён живой режим',
            )
          }
          className="border border-line px-3 py-2 text-sm text-ink"
        >
          {user.mode === 'live' ? 'В демо' : 'В живой режим'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void onSave(
              user.id,
              { emailVerified: !user.emailVerified },
              user.emailVerified ? 'Подтверждение снято' : 'Почта подтверждена',
            )
          }
          className="border border-line px-3 py-2 text-sm text-ink"
        >
          {user.emailVerified ? 'Снять подтверждение почты' : 'Подтвердить почту'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void onSave(
              user.id,
              { autoapplyPaused: !user.autoapplyPaused },
              user.autoapplyPaused ? 'Пауза снята' : 'Автоотклик на паузе',
            )
          }
          className="border border-line px-3 py-2 text-sm text-ink"
        >
          {user.autoapplyPaused ? 'Снять паузу' : 'Пауза автоотклика'}
        </button>
        {user.blockedUntil > 0 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void onSave(user.id, { clearBlock: true }, 'Блок снят')}
            className="border border-line px-3 py-2 text-sm text-ink"
          >
            Снять блок площадки
          </button>
        )}
        {user.telegramLinked && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void onSave(user.id, { unlinkTelegram: true }, 'Telegram отвязан')}
            className="border border-line px-3 py-2 text-sm text-ink"
          >
            Отвязать Telegram
          </button>
        )}
        {!self && user.role === 'user' && (
          <button
            type="button"
            disabled={busy || !user.emailVerified}
            onClick={() => void onSave(user.id, { role: 'owner' }, 'Роль создателя выдана')}
            className="border border-line px-3 py-2 text-sm text-ink disabled:opacity-50"
          >
            Сделать создателем
          </button>
        )}
        {!self && user.role === 'owner' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void onSave(user.id, { role: 'user' }, 'Роль создателя снята')}
            className="border border-line px-3 py-2 text-sm text-ink"
          >
            Снять роль создателя
          </button>
        )}
        <button type="button" onClick={onOpen} className="border border-line px-3 py-2 text-sm text-muted">
          Права доступа
        </button>
      </div>

      {open && (
        <ul className="mt-3 space-y-1 font-mono text-xs text-muted">
          {rights.length === 0 && <li>Живых и прошлых прав в последних 20 записях нет.</li>}
          {rights.map((r) => (
            <li key={r.paymentId} className="flex flex-wrap items-center gap-2">
              <span>
                #{r.paymentId} {r.planId} · {r.provider} · {r.expiresAt ? fmt(r.expiresAt) : 'без срока'}
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void onSave(user.id, { revokePaymentId: r.paymentId }, `Право #${r.paymentId} закрыто`)
                }
                className="border border-line px-2 py-0.5 text-ink"
              >
                Закрыть
              </button>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}
