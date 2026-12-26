import { useCallback, useEffect } from 'react';
import { queryClient } from '@/lib/queryClient';
import { useAuth } from '@/hooks/use-auth';
import { canonicalRole } from '@shared/roleNormalize';

// Performance optimization hook for faster app loading
export function usePerformanceOptimizations() {
  const { user } = useAuth();
  const role = canonicalRole(user?.role);
  // GET /api/projects is requireStaff (admin/gc/projectManager). Prefetching
  // it for client/designer/sub fired a guaranteed 403 + console error on
  // every page load (2026-12-21 role audit). Notifications need a signed-in
  // user too — prefetching before auth hydrates fired 401s.
  const canPrefetchProjects = role === 'admin' || role === 'gc' || role === 'projectManager';
  // Prefetch critical data on app initialization
  const prefetchCriticalData = useCallback(async () => {
    if (!user) return;
    // Only prefetch if cache is empty to avoid unnecessary requests
    if (canPrefetchProjects && !queryClient.getQueryData(['/api/projects'])) {
      queryClient.prefetchQuery({
        queryKey: ['/api/projects'],
        staleTime: 10 * 60 * 1000, // 10 minutes
        gcTime: 20 * 60 * 1000,
      });
    }

    if (!queryClient.getQueryData(['/api/notifications'])) {
      queryClient.prefetchQuery({
        queryKey: ['/api/notifications'],
        staleTime: 2 * 60 * 1000, // 2 minutes
        gcTime: 5 * 60 * 1000,
      });
    }
  }, [user, canPrefetchProjects]);

  // Clean up stale cache entries periodically
  const optimizeCache = useCallback(() => {
    // Remove queries that haven't been used in 30 minutes
    queryClient.getQueryCache().getAll().forEach((query) => {
      const lastUsed = query.state.dataUpdatedAt;
      const thirtyMinutesAgo = Date.now() - 30 * 60 * 1000;
      
      if (lastUsed < thirtyMinutesAgo && !query.getObserversCount()) {
        queryClient.removeQueries({ queryKey: query.queryKey });
      }
    });
  }, []);

  useEffect(() => {
    // Initialize performance optimizations
    prefetchCriticalData();
    
    // Set up periodic cache optimization
    const cacheCleanup = setInterval(optimizeCache, 10 * 60 * 1000); // Every 10 minutes
    
    return () => {
      clearInterval(cacheCleanup);
    };
  }, [prefetchCriticalData, optimizeCache]);

  return {
    prefetchCriticalData,
    optimizeCache,
  };
}

// Global cache configuration for better performance
export const performanceQueryConfig = {
  // Static data that rarely changes
  staticData: {
    staleTime: 30 * 60 * 1000, // 30 minutes
    gcTime: 60 * 60 * 1000, // 1 hour
    refetchOnWindowFocus: false,
    refetchOnMount: false,
  },
  
  // Dynamic data that changes occasionally
  dynamicData: {
    staleTime: 5 * 60 * 1000, // 5 minutes
    gcTime: 15 * 60 * 1000, // 15 minutes
    refetchOnWindowFocus: false,
    refetchOnMount: false,
  },
  
  // Frequently changing data
  liveData: {
    staleTime: 30 * 1000, // 30 seconds
    gcTime: 2 * 60 * 1000, // 2 minutes
    refetchOnWindowFocus: true,
    refetchOnMount: true,
  },
};