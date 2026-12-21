import { createContext, useContext, useEffect, ReactNode } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '@/lib/queryClient';
import { useAuth } from '@/hooks/use-auth';

export interface Branding {
  orgId: string | null; companyName: string; tagline: string; logoUrl?: string | null;
  primaryColor: string; secondaryColor: string; accentColor: string;
  contactEmail: string; contactPhone: string; website: string; address: string;
  clientWelcome: string; setupComplete: boolean;
}
interface BrandingContextType {
  branding?: Branding; logoUrl?: string | null; companyName: string; isLoading: boolean;
  uploadLogo: (file: File) => Promise<void>; removeLogo: () => Promise<void>;
  saveBranding: (patch: Partial<Branding>) => Promise<void>;
}
const BrandingContext = createContext<BrandingContextType | undefined>(undefined);
const HEX = /^#[0-9a-fA-F]{6}$/;

export function BrandingProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { activeOrgId, isAuthenticated } = useAuth();
  // Org in the cache key: switching builder can never paint the prior
  // builder's logo/colors from a shared React Query cache entry.
  const queryKey = ['/api/branding', activeOrgId || 'legacy'];
  const { data: branding, isLoading } = useQuery<Branding>({
    queryKey, staleTime: 5 * 60 * 1000, enabled: isAuthenticated,
  });
  useEffect(() => {
    if (!branding) return;
    const root = document.documentElement.style;
    if (HEX.test(branding.primaryColor)) {
      root.setProperty('--theme-primary', branding.primaryColor);
      root.setProperty('--accent-color', branding.accentColor || branding.primaryColor);
    }
    if (HEX.test(branding.secondaryColor)) root.setProperty('--brand-secondary', branding.secondaryColor);
  }, [branding]);
  const invalidate = () => queryClient.invalidateQueries({ queryKey });
  const uploadMutation = useMutation({
    mutationFn: async (file: File) => { const f = new FormData(); f.append('logo', file); return apiRequest('POST', '/api/branding/logo', f); },
    onSuccess: invalidate,
  });
  const removeMutation = useMutation({ mutationFn: async () => apiRequest('DELETE', '/api/branding/logo'), onSuccess: invalidate });
  const saveMutation = useMutation({
    mutationFn: async (patch: Partial<Branding>) => apiRequest('PUT', '/api/branding/settings', patch),
    onSuccess: invalidate,
  });
  return <BrandingContext.Provider value={{
    branding, logoUrl: branding?.logoUrl, companyName: branding?.companyName || 'Skyeline Homes', isLoading,
    uploadLogo: async (f) => { await uploadMutation.mutateAsync(f); },
    removeLogo: async () => { await removeMutation.mutateAsync(); },
    saveBranding: async (p) => { await saveMutation.mutateAsync(p); },
  }}>{children}</BrandingContext.Provider>;
}
export function useBranding() {
  const c = useContext(BrandingContext);
  if (!c) throw new Error('useBranding must be used within a BrandingProvider');
  return c;
}
