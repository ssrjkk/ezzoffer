import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { AdminPanel } from '@/components/dashboard/admin-panel';
import { adminPlanOptions, listAdminUsers } from '@/lib/admin-users';
import { getCurrentUser } from '@/lib/auth';
import { isOwner } from '@/lib/plans';

export const metadata: Metadata = { title: 'Админ-панель' };
export const dynamic = 'force-dynamic';

export default async function AdminPage() {
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  if (!isOwner(user)) redirect('/dashboard');
  return (
    <AdminPanel selfId={user.id} initialUsers={listAdminUsers('')} plans={adminPlanOptions()} />
  );
}
