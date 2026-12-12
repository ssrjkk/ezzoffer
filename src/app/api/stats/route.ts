import { requireSubscription } from '@/lib/api';
import { getStats } from '@/lib/stats';
import { NO_STORE_HEADERS } from '@/lib/http';

export async function GET() {
  const access = await requireSubscription();
  if ('error' in access) return access.error;
  const { user } = access;
  return Response.json({ stats: getStats(user.id) }, { headers: NO_STORE_HEADERS });
}
