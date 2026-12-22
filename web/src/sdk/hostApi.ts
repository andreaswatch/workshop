import type {
  AppConfig,
  CadFilesPayload,
  FsReadResult,
  FsTreeNode,
  GitStatusResult,
  InventoryPayload,
  PluginManifest,
} from "./types";

const FETCH_TIMEOUT_MS = 12000;
const FETCH_RETRIES = 2;

/**
 * JSON fetch with a hard timeout and automatic retries for idempotent GETs.
 * Some reverse-proxy chains (nginx HTTP/2 + unbuffered streaming) can leave a
 * fetch pending forever even though the server completed the response; the
 * timeout turns that into a retryable error instead of a silent hang, and
 * repeated failure surfaces as a visible error instead of stale fallback data.
 */
async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const method = (init?.method || "GET").toUpperCase();
  const attempts = method === "GET" ? FETCH_RETRIES + 1 : 1;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
    try {
      const res = await fetch(url, { cache: "no-store", ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      const text = await res.text();
      let data: any = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { detail: text };
      }
      if (!res.ok) {
        throw new Error(data.detail || data.error || `HTTP ${res.status}`);
      }
      return data as T;
    } catch (err) {
      lastError = err;
      const message = err instanceof Error ? err.message : String(err);
      // Only retry transient network/timeout failures, never HTTP error responses.
      if (err instanceof TypeError || /timeout|abort/i.test(message)) {
        continue;
      }
      throw err;
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`${method} ${url} failed after ${attempts} attempt(s): ${reason}`);
}

export interface AgentToken {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  default_session?: string;
  created_at: string;
  last_used_at: string | null;
  revoked: boolean;
}

export interface BrowserSession {
  client_id: string;
  name: string;
  device: string;
  connected_at: number;
  last_seen: number;
  state: Record<string, any>;
}

export const hostApi = {
  fetchConfig: () => jsonFetch<AppConfig>("/api/config"),
  fetchPlugins: async (): Promise<PluginManifest[]> => {
    const res = await jsonFetch<{ plugins: PluginManifest[] }>("/api/plugins");
    return res.plugins || [];
  },
  fetchInventory: () => jsonFetch<InventoryPayload>("/api/inventory"),
  fetchSnapmakerLive: (machineId?: string) =>
    jsonFetch<{ online: boolean; live?: any; error?: string }>(
      `/api/snapmaker-live${machineId ? `?id=${encodeURIComponent(machineId)}` : ""}`
    ),
  fetchCadFiles: () => jsonFetch<CadFilesPayload>("/api/cad-files"),
  updateSolidcraft: (force = false) =>
    jsonFetch<any>("/api/solidcraft-update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force }),
    }),
  updateRepos: () => jsonFetch<any>("/api/update", { method: "POST" }),
  restartServer: () => jsonFetch<any>("/api/restart", { method: "POST" }),

  sessions: () => jsonFetch<{ sessions: BrowserSession[] }>("/api/sessions"),

  tokens: {
    list: () => jsonFetch<{ tokens: AgentToken[] }>("/api/tokens"),
    create: (name: string, scopes: string[], defaultSession = "") =>
      jsonFetch<{ token: string; record: AgentToken }>("/api/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, scopes, default_session: defaultSession }),
      }),
    revoke: (id: string) =>
      jsonFetch<{ ok: boolean; id: string }>(`/api/tokens/${encodeURIComponent(id)}/revoke`, {
        method: "POST",
      }),
    updateScopes: (id: string, scopes: string[]) =>
      jsonFetch<{ ok: boolean; record: AgentToken }>(`/api/tokens/${encodeURIComponent(id)}/scopes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scopes }),
      }),
  },

  fs: {
    tree: async (path = "", depth = 5): Promise<FsTreeNode> => {
      const res = await jsonFetch<{ tree: FsTreeNode }>(
        `/api/fs/tree?path=${encodeURIComponent(path)}&depth=${depth}`
      );
      return res.tree;
    },
    read: (path: string) =>
      jsonFetch<FsReadResult>(`/api/fs/read?path=${encodeURIComponent(path)}`),
    rawUrl: (path: string) => `/api/fs/read?path=${encodeURIComponent(path)}&raw=true`,
    write: (path: string, content: string, expected_etag?: string) =>
      jsonFetch<{ ok: boolean; path: string; size: number; mtime: number; etag: string }>(
        "/api/fs/write",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path, content, expected_etag, create_parents: true }),
        }
      ),
    mkdir: (path: string) =>
      jsonFetch<{ ok: boolean; path: string }>("/api/fs/mkdir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      }),
    move: (src: string, dst: string) =>
      jsonFetch<{ ok: boolean; src: string; dst: string }>("/api/fs/move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ src, dst }),
      }),
    remove: (path: string) =>
      jsonFetch<{ ok: boolean; path: string }>(
        `/api/fs/delete?path=${encodeURIComponent(path)}`,
        { method: "DELETE" }
      ),
    upload: async (dirPath: string, file: File) => {
      const fd = new FormData();
      fd.append("dir_path", dirPath);
      fd.append("file", file);
      return jsonFetch<{ ok: boolean; path: string; size: number; etag: string }>("/api/fs/upload", {
        method: "POST",
        body: fd,
      });
    },
    gitStatus: () => jsonFetch<GitStatusResult>("/api/fs/git/status"),
    gitDiff: (path?: string) =>
      jsonFetch<{ is_git: boolean; diff: string }>(
        `/api/fs/git/diff${path ? `?path=${encodeURIComponent(path)}` : ""}`
      ),
    gitCommit: (message: string, paths?: string[]) =>
      jsonFetch<{ ok: boolean; stdout: string }>("/api/fs/git/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, paths }),
      }),
  },
};
