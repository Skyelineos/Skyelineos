import { QueryClient } from '@tanstack/react-query';
import { auth } from '@/lib/firebase';
import { orgHeaders } from '@/lib/orgHeader';

// ── Auth-ready gate ──────────────────────────────────────────────────────────
// Firebase Auth restores the persisted user from IndexedDB/localStorage
// ASYNCHRONOUSLY on page load. React Query kicks off queries the moment a
// component mounts, which used to race and fire requests with no Bearer
// token → 401 → dashboard errors + E2E flake.
//
// waitForAuth() resolves on the first onAuthStateChanged tick (fires with
// either a user or null). The promise is memoized so every fetch after the
// first paints is essentially a no-op await.
let authReadyPromise: Promise<void> | null = null;
function waitForAuth(): Promise<void> {
  if (!authReadyPromise) {
    authReadyPromise = new Promise((resolve) => {
      const unsubscribe = auth.onAuthStateChanged(() => {
        unsubscribe();
        resolve();
      });
    });
  }
  return authReadyPromise;
}

// Wave27: no mock-data fallback anywhere. A failed request is an error
// the UI must surface — never fabricated projects/contacts/revenue
// (the old dev/replit fallback invented all three on API failure).

// Firebase token-based fetcher
const defaultFetcher = async (url: string) => {
  try {
    // Set up headers with Firebase authentication
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...orgHeaders(),
    };

    // Wait for Firebase Auth to hydrate from persistence before deciding
    // whether to attach a Bearer token. Prevents the initial-paint race
    // where auth.currentUser is still null even though the user is signed in.
    await waitForAuth();

    // Get Firebase ID token and add to Authorization header
    try {
      const currentUser = auth.currentUser;
      if (currentUser) {
        const token = await currentUser.getIdToken();
        if (token) {
          headers['Authorization'] = `Bearer ${token}`;
        }
      }
    } catch (tokenError) {
      console.warn('Failed to get Firebase token:', tokenError);
      // Continue without token - some endpoints may not require auth
    }

    const response = await fetch(url, {
      headers,
    });

    if (!response.ok) {
      throw new Error(`API request failed: ${response.status} for ${url}`);
    }
    
    return response.json();
  } catch (error) {
    console.warn(`API request error for ${url}:`, (error as Error).message);
    throw error;
  }
};

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: async ({ queryKey }) => {
        return defaultFetcher(queryKey[0] as string);
      },
      staleTime: 5 * 60 * 1000, // 5 minutes
      gcTime: 10 * 60 * 1000, // 10 minutes
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

// Dual-signature apiRequest:
//   Modern: apiRequest(url, options?)                  — fetch-style
//   Legacy: apiRequest(method, url, body?)             — axios-style used across older components
// Both are supported so we don't have to rewrite ~90 callsites in one pass.
export const apiRequest = async (
  arg1: string,
  arg2: RequestInit | string = {},
  arg3?: unknown,
) => {
  let url: string;
  let options: RequestInit = {};

  const LEGACY_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
  if (typeof arg2 === 'string' && LEGACY_METHODS.has(arg1.toUpperCase())) {
    // Legacy 3-arg form
    const method = arg1.toUpperCase();
    url = arg2;
    options = {
      method,
      ...(arg3 !== undefined && method !== 'GET'
        ? { body: (typeof arg3 === 'string' || arg3 instanceof FormData) ? arg3 : JSON.stringify(arg3) }
        : {}),
    };
  } else {
    url = arg1;
    options = (typeof arg2 === 'object' && arg2 !== null ? arg2 : {}) as RequestInit;
  }

  try {
    const method = options.method || 'GET';
    
    // Build headers with Firebase authentication
    const headers: Record<string, string> = {
      'Cache-Control': 'no-cache', // Force refresh
      ...(options.headers as Record<string, string> || {}),
      ...orgHeaders(),
    };
    // Wave 25-B: FormData must NOT carry a manual Content-Type — the
    // browser sets multipart/form-data with its boundary. Forcing
    // application/json (the old default) made every multipart upload
    // through apiRequest unreadable by the server.
    if (options.body instanceof FormData) {
      delete headers['Content-Type'];
    } else if (!headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    if (!orgHeaders()['X-Org-Id']) delete headers['X-Org-Id'];

    // Wait for Firebase Auth to hydrate before reading currentUser.
    await waitForAuth();

    // Get Firebase ID token and add to Authorization header
    try {
      const currentUser = auth.currentUser;
      if (currentUser) {
        const token = await currentUser.getIdToken();
        if (token) {
          headers['Authorization'] = `Bearer ${token}`;
        }
      }
    } catch (tokenError) {
      console.warn('Failed to get Firebase token:', tokenError);
      // Continue without token for endpoints that may not require auth
    }

    // Firebase API requests with token authentication
    const response = await fetch(url, {
      ...options,
      method,
      headers,
    });

    if (!response.ok) {
      throw new Error(`API request failed: ${response.status} for ${url}`);
    }
    
    // Check if response is JSON before parsing
    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      return response.json();
    } else {
      const text = await response.text();
      console.warn(`Non-JSON response from ${url}:`, text.substring(0, 200));
      throw new Error(`Expected JSON response but got: ${contentType}`);
    }
  } catch (error) {
    console.warn(`API ${options.method || 'GET'} request error for ${url}:`, (error as Error).message);
    throw error;
  }
};