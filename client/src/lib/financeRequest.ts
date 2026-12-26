import { authFetch } from '@/lib/authFetch';

export async function financeRequest<T>(
  url: string,
  body?: object
): Promise<T> {
  const response = await authFetch(url, {
    method: body ? 'POST' : 'GET',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    throw new Error(
      details?.error || 'Request failed (' + response.status + ').'
    );
  }
  return response.json();
}
