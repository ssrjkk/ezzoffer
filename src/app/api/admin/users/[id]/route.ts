import { NextResponse } from 'next/server';
import { badRequest, readJson } from '@/lib/api';
import { requireOwner } from '@/lib/admin-guard';
import { adminUserById, listEntitlements, patchAdminUser, type AdminPatch } from '@/lib/admin-users';
import { NO_STORE_HEADERS, parseParamId } from '@/lib/http';
import type { User } from '@/lib/db';

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  const gate = await requireOwner();
  if ('error' in gate) return gate.error;
  const { id: raw } = await ctx.params;
  const id = parseParamId(raw);
  if (id === null) return badRequest('Некорректный id');
  const user = adminUserById(id);
  if (!user) return NextResponse.json({ error: 'Пользователь не найден' }, { status: 404, headers: NO_STORE_HEADERS });
  return NextResponse.json(
    { user, entitlements: listEntitlements(id) },
    { headers: NO_STORE_HEADERS },
  );
}

export async function PATCH(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const gate = await requireOwner();
  if ('error' in gate) return gate.error;
  const { id: raw } = await ctx.params;
  const id = parseParamId(raw);
  if (id === null) return badRequest('Некорректный id');

  const { data, error } = await readJson<AdminPatch>(request);
  if (error) return error;
  if (!data || typeof data !== 'object') return badRequest('Пустое тело');

  const patch: AdminPatch = {};
  if (typeof data.name === 'string') patch.name = data.name;
  if (typeof data.email === 'string') patch.email = data.email;
  if (data.mode === 'demo' || data.mode === 'live') patch.mode = data.mode;
  if (typeof data.emailVerified === 'boolean') patch.emailVerified = data.emailVerified;
  if (typeof data.autoapplyPaused === 'boolean') patch.autoapplyPaused = data.autoapplyPaused;
  if (data.clearBlock === true) patch.clearBlock = true;
  if (data.unlinkTelegram === true) patch.unlinkTelegram = true;
  if (typeof data.city === 'string') patch.city = data.city;
  if (data.salary === null || typeof data.salary === 'number') patch.salary = data.salary;
  if (data.role === 'user' || data.role === 'owner') patch.role = data.role satisfies User['role'];
  if (typeof data.grantPlan === 'string' && data.grantPlan.trim()) patch.grantPlan = data.grantPlan.trim();
  if (data.clearPlan === true) patch.clearPlan = true;
  if (typeof data.revokePaymentId === 'number') patch.revokePaymentId = data.revokePaymentId;

  if (Object.keys(patch).length === 0) return badRequest('Нечего менять');

  const result = patchAdminUser(gate.user.id, id, patch);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400, headers: NO_STORE_HEADERS });
  return NextResponse.json(
    { user: result.user, entitlements: listEntitlements(id) },
    { headers: NO_STORE_HEADERS },
  );
}
