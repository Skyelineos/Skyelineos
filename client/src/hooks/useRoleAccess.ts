import { useCallback, useMemo } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { useAdminView } from '@/contexts/AdminViewContext';

export type UserRole = 'client' | 'subcontractor' | 'designer' | 'projectManager' | 'gc' | 'admin';

/**
 * Hook for checking role-based access permissions
 * Includes admin view override functionality
 *
 * BUGFIX 2026-06: `gc` was being collapsed into `projectManager` during
 * normalization, which meant every PM had GC-equivalent access (financials,
 * settings, all writes). The two roles are now distinct so RoleGuards can
 * gate financial / admin paths separately.
 *
 * SKY-004 (Dec 8, 2026) — LISTENER-LOOP FIX: `hasRole` and every
 * `canAccess*` used to be plain arrow functions rebuilt on EVERY render,
 * so any component with a `useEffect(..., [hasRole])` subscription
 * (SignoffQueueCard) unsubscribed + resubscribed its Firestore listener on
 * every render. Combined with the legacy useAuth `user` object also being
 * rebuilt per render, the snapshot → setState → re-render → resubscribe
 * cycle was self-sustaining at ~1/sec, re-reading the full result set from
 * the server each time (~70k reads/min Dec 4–7, 142M reads total). All
 * callbacks are now useCallback'd and the returned object is memoized, so
 * their identity only changes when the underlying user/role actually changes.
 */
function getUserRole(userRole: string): UserRole {
  // Normalize role names for consistent handling across frontend/backend
  const normalizedRole = (userRole || '').toLowerCase().replace(/_/g, '');

  switch (normalizedRole) {
    case 'admin':
      return 'admin';
    case 'gc':                  // Skyeline Team — full GC access (Tyler)
      return 'gc';
    case 'projectManager':      // PM — operational delegate, NO financials
    case 'pm':
      return 'projectManager';
    case 'client':
    case 'homeowner':
      return 'client';
    case 'sub':                 // Subcontractor short form
    case 'subcontractor':
      return 'subcontractor';
    case 'designer':
      return 'designer';
    default:
      return 'client';
  }
}

export function useRoleAccess() {
  const { user, isAuthenticated } = useAuth();
  const { isAdminView } = useAdminView();

  const currentRole = useMemo(() => user ? getUserRole(user.role) : null, [user]);

  const hasRole = useCallback((allowedRoles: UserRole | UserRole[]): boolean => {
    if (!isAuthenticated || !user || !currentRole) {
      return false;
    }

    // Admin view override - admins can access any portal when in admin mode
    if (isAdminView && currentRole === 'admin') {
      return true;
    }

    const roles = Array.isArray(allowedRoles) ? allowedRoles : [allowedRoles];
    return roles.includes(currentRole);
  }, [isAuthenticated, user, currentRole, isAdminView]);

  const canAccessDashboard = useCallback((): boolean => {
    return hasRole(['admin', 'gc', 'projectManager']);
  }, [hasRole]);

  const canAccessProjects = useCallback((): boolean => {
    return hasRole(['admin', 'gc', 'projectManager']);
  }, [hasRole]);

  const canAccessContacts = useCallback((): boolean => {
    return hasRole(['admin', 'gc', 'projectManager']);
  }, [hasRole]);

  // Financials — GC + admin only. PMs are explicitly excluded per Tyler's
  // direction ("shouldn't have the financials"). Read-block, not just write.
  const canAccessFinancials = useCallback((): boolean => {
    return hasRole(['admin', 'gc']);
  }, [hasRole]);

  // Settings — GC + admin only. Includes role changes, integrations,
  // subscription mgmt, branding.
  const canAccessSettings = useCallback((): boolean => {
    return hasRole(['admin', 'gc']);
  }, [hasRole]);

  const canAccessAccounting = useCallback((): boolean => {
    return hasRole(['admin', 'gc']);
  }, [hasRole]);

  const canAccessMessages = useCallback((): boolean => {
    return hasRole(['admin', 'gc', 'projectManager']);
  }, [hasRole]);

  const canAccessSchedule = useCallback((): boolean => {
    return hasRole(['admin', 'gc', 'projectManager']);
  }, [hasRole]);

  const canAccessClientPortal = useCallback((clientId?: string): boolean => {
    // Admin in admin view mode can access any client portal
    if (isAdminView && currentRole === 'admin') {
      return true;
    }

    // Regular clients can only access their own portal
    if (currentRole === 'client') {
      return !clientId || clientId === user?.id.toString();
    }

    return false;
  }, [isAdminView, currentRole, user]);

  const canAccessSubcontractorPortal = useCallback((subcontractorId?: string): boolean => {
    // Admin in admin view mode can access any subcontractor portal
    if (isAdminView && currentRole === 'admin') {
      return true;
    }

    // Regular subcontractors can only access their own portal
    if (currentRole === 'subcontractor') {
      return !subcontractorId || subcontractorId === user?.id.toString();
    }

    return false;
  }, [isAdminView, currentRole, user]);

  const canAccessDesignerPortal = useCallback((designerId?: string): boolean => {
    // Admin in admin view mode can access any designer portal
    if (isAdminView && currentRole === 'admin') {
      return true;
    }

    // Regular designers can only access their own portal
    if (currentRole === 'designer') {
      return !designerId || designerId === user?.id.toString();
    }

    return false;
  }, [isAdminView, currentRole, user]);

  const getHomeRoute = useCallback((): string => {
    if (!currentRole) return '/login';

    switch (currentRole) {
      case 'admin':
        return '/dashboard';
      case 'gc':
        return '/dashboard';
      case 'projectManager':
        return '/projects';
      case 'client':
        return '/client-portal';
      case 'subcontractor':
        return '/subcontractor-portal';
      case 'designer':
        return '/designer-portal';
      default:
        return '/login';
    }
  }, [currentRole]);

  return useMemo(() => ({
    currentRole,
    hasRole,
    canAccessDashboard,
    canAccessProjects,
    canAccessContacts,
    canAccessFinancials,
    canAccessSettings,
    canAccessAccounting,
    canAccessMessages,
    canAccessSchedule,
    canAccessClientPortal,
    canAccessSubcontractorPortal,
    canAccessDesignerPortal,
    getHomeRoute,
    isAdminView,
    isAuthenticated,
  }), [currentRole, hasRole, canAccessDashboard, canAccessProjects, canAccessContacts, canAccessFinancials, canAccessSettings, canAccessAccounting, canAccessMessages, canAccessSchedule, canAccessClientPortal, canAccessSubcontractorPortal, canAccessDesignerPortal, getHomeRoute, isAdminView, isAuthenticated]);
}
