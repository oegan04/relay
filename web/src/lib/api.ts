import type { AssetDto, CollectionDto, EventRow, PortalInfo, Stats } from "./types.js";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init.body && !(init.body instanceof Blob) ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
  });

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  const parsed: unknown = text ? JSON.parse(text) : {};

  if (!response.ok) {
    const body = (parsed ?? {}) as Record<string, unknown>;
    throw new ApiError(
      response.status,
      typeof body.error === "string" ? body.error : "request_failed",
      typeof body.message === "string" ? body.message : `Request failed (${response.status})`,
      body,
    );
  }
  return parsed as T;
}

function json(body: unknown): RequestInit {
  return { body: JSON.stringify(body) };
}

export const portalApi = {
  info: (token: string) => request<PortalInfo>(`/api/portal/${encodeURIComponent(token)}`),
};

export const adminApi = {
  session: () => request<{ authenticated: boolean }>("/api/admin/session"),
  logIn: (password: string) => request<{ ok: true }>("/api/admin/session", { method: "POST", ...json({ password }) }),
  logOut: () => request<void>("/api/admin/session", { method: "DELETE" }),

  stats: () => request<Stats>("/api/admin/stats"),
  events: (limit = 50) => request<{ events: EventRow[] }>(`/api/admin/events?limit=${limit}`),

  collections: () => request<{ collections: CollectionDto[] }>("/api/admin/collections"),
  createCollection: (name: string, instructions: string) =>
    request<{ collection: CollectionDto }>("/api/admin/collections", { method: "POST", ...json({ name, instructions }) }),
  updateCollection: (id: string, patch: { name?: string; instructions?: string; closed?: boolean }) =>
    request<{ collection: CollectionDto }>(`/api/admin/collections/${id}`, { method: "PATCH", ...json(patch) }),
  rotateToken: (id: string) =>
    request<{ collection: CollectionDto }>(`/api/admin/collections/${id}/rotate-token`, { method: "POST" }),
  deleteCollection: (id: string) => request<void>(`/api/admin/collections/${id}`, { method: "DELETE" }),

  assets: (query: Record<string, string | number | boolean | undefined>) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== false && value !== "") params.set(key, String(value));
    }
    return request<{ assets: AssetDto[]; total: number; totalBytes: number }>(`/api/admin/assets?${params}`);
  },
  asset: (id: string) => request<{ asset: AssetDto; probe: unknown }>(`/api/admin/assets/${id}`),
  star: (id: string, starred: boolean) =>
    request<{ asset: AssetDto }>(`/api/admin/assets/${id}/star`, { method: "POST", ...json({ starred }) }),
  verify: (id: string) =>
    request<{ ok: boolean; expected: string; actual: string | null; size: number | null }>(
      `/api/admin/assets/${id}/verify`,
      { method: "POST" },
    ),
  trash: (id: string) => request<{ asset: AssetDto }>(`/api/admin/assets/${id}`, { method: "DELETE" }),
  restore: (id: string) => request<{ asset: AssetDto }>(`/api/admin/assets/${id}/restore`, { method: "POST" }),
  purge: (id: string) => request<void>(`/api/admin/assets/${id}/purge`, { method: "DELETE" }),
};

export function originalUrl(id: string, options: { inline?: boolean } = {}): string {
  return `/api/admin/assets/${id}/original${options.inline ? "?inline=1" : ""}`;
}

export function thumbnailUrl(id: string): string {
  return `/api/admin/assets/${id}/thumbnail`;
}

export function zipUrl(selection: Record<string, string | number | boolean | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(selection)) {
    if (value !== undefined && value !== false && value !== "") params.set(key, String(value));
  }
  return `/api/admin/download.zip?${params}`;
}

export function manifestUrl(selection: Record<string, string | number | boolean | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(selection)) {
    if (value !== undefined && value !== false && value !== "") params.set(key, String(value));
  }
  return `/api/admin/checksums.sha256?${params}`;
}
