export const ALLERGENS = ["peanut", "tree_nut", "dairy", "gluten", "soy", "egg", "shellfish"] as const;
export const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Pune", "Chennai"] as const;
export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;

export type UserProfile = {
  id: string;
  email: string | null;
  diet: string;
  allergens: string[];
  city: string;
  budget: number | null;
  address: string;
  lat: number;
  lng: number;
};

let cachedCsrf = "";
export const setCsrfToken = (t: string) => { cachedCsrf = t; };
export const getCsrfToken = () => cachedCsrf;

export async function apiFetch<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const method = (init.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD" && cachedCsrf && !headers.has("x-csrf-token")) {
    headers.set("x-csrf-token", cachedCsrf);
  }
  const res = await fetch(path, { ...init, headers, credentials: "same-origin" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = typeof data?.error === "string" ? data.error : Array.isArray(data?.error) ? data.error.map((i: any) => i.message).join("; ") : `Request failed (${res.status})`;
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data as T;
}

export async function fetchMe(): Promise<{ user: UserProfile; csrf_token: string } | null> {
  try {
    const data = await apiFetch<{ user: UserProfile; csrf_token: string }>("/api/auth/me");
    setCsrfToken(data.csrf_token);
    return data;
  } catch {
    return null;
  }
}

export function formatError(err: unknown) {
  return err instanceof Error ? err.message : "Something went wrong";
}
