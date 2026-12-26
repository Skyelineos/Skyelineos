import { useQuery } from '@tanstack/react-query';
import { authFetch } from '@/lib/authFetch';

export interface PreferredVendor {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  trade?: string;
  preferredCategories?: string[];
}

/**
 * Fetch contacts that are flagged as preferred vendors for the given selection
 * category. Contacts are sub/vendor role with `preferredCategories` containing
 * the category string from selectionsTemplate.
 *
 * If no contacts have been tagged yet, returns an empty array — `RequestBidUpdate`
 * shows a disabled "Request bid" button with a tooltip explaining why.
 */
export function usePreferredVendors(category?: string) {
  return useQuery<PreferredVendor[]>({
    queryKey: ['preferred-vendors', category || 'none'],
    enabled: !!category,
    queryFn: async () => {
      if (!category) return [];
      // API DTO: designer cannot read contacts directly (rules isGC).
      const res = await authFetch(`/api/contacts/preferred-vendors?category=${encodeURIComponent(category)}`);
      if (!res.ok) throw new Error(`preferred-vendors failed (${res.status})`);
      const rows: unknown = await res.json();
      return Array.isArray(rows) ? (rows as PreferredVendor[]) : [];
    },
    staleTime: 60_000,
  });
}
