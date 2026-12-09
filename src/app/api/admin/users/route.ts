import { NextResponse } from 'next/server';
import { requireOwner } from '@/lib/admin-guard';
import { adminPlanOptions, listAdminUsers } from '@/lib/admin-users';
import { NO_STORE_HEADERS } from '@/lib/http';

export async function GET(request: Request) {
  const gate = await requireOwner();
  if ('error' in gate) return gate.error;
  const url = new URL(request.url);
  const q = url.searchParams.get('q') ?? '';
  const limit = Number(url.searchParams.get('limit') ?? '50');
  return NextResponse.json(
    { users: listAdminUsers(q, limit), plans: adminPlanOptions() },
    { headers: NO_STORE_HEADERS },
  );
}
