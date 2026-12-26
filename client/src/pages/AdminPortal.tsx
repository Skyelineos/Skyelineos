import { UserManagement } from '@/components/admin/UserManagement';

/**
 * Admin Portal (QA wave 2C, Dec 17 2026).
 *
 * This page previously showed invented user/project/revenue/uptime
 * numbers, fake recent activity, phase counts, revenue metrics, a
 * fake database-health tab, and report buttons that did nothing.
 * None of it read real records. All of that is removed; the only
 * real admin
 * surface here is user management. Add tabs back only when they are
 * backed by real data.
 */
export default function AdminPortal() {
  return (
    <div className="min-h-screen bg-gray-50">
      <div className="bg-white border-b">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="py-6">
            <h1 className="font-heading text-2xl sm:text-3xl font-semibold text-brand-black tracking-tight">Admin Portal</h1>
            <p className="text-sm text-gray-600">User management</p>
          </div>
        </div>
      </div>
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <UserManagement />
      </div>
    </div>
  );
}
