import { auth } from "@/lib/firebase";
import { applyOrgHeader } from "@/lib/orgHeader";

export async function authFetch(input: RequestInfo, init: RequestInit = {}) {
  const token = auth.currentUser ? await auth.currentUser.getIdToken() : null;
  const headers = new Headers(init.headers || {});
  if (token) headers.set("Authorization", `Bearer ${token}`);
  applyOrgHeader(headers); // wave17 X-Org-Id when active selection
  return fetch(input, { ...init, headers });
}