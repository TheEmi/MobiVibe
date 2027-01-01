import type {
  CreateSessionBody,
  DirListing,
  FileContent,
  FileListing,
  GitResult,
  GitStatus,
  HarnessInfo,
  OpenSessionBody,
  PreviewLink,
  PreviewPorts,
  SecretInfo,
  SessionSummary,
  TailscaleStatus,
} from "../../../shared/protocol.ts";

/** Where the gateway is and how to authenticate. */
export interface Connection {
  /** Gateway origin, e.g. https://box.tailnet.ts.net. Empty = the page's own origin. */
  baseUrl: string;
  token: string;
}

const STORAGE_KEY = "mobivibe.connection";

/** Saved connection, or one from a `#token=` link (which is then saved and removed from the URL). */
export function loadConnection(): Connection | null {
  const hash = new URLSearchParams(location.hash.slice(1));
  const token = hash.get("token");
  if (token) {
    const conn = { baseUrl: hash.get("server") ?? "", token };
    saveConnection(conn);
    history.replaceState(null, "", location.pathname + location.search);
    return conn;
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Connection) : null;
  } catch {
    return null;
  }
}

export function saveConnection(conn: Connection | null): void {
  if (conn) localStorage.setItem(STORAGE_KEY, JSON.stringify(conn));
  else localStorage.removeItem(STORAGE_KEY);
}

export function wsUrl(conn: Connection): string {
  const base = new URL(conn.baseUrl || location.origin);
  base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  base.pathname = "/ws";
  return base.toString();
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(conn: Connection, path: string, body?: unknown): Promise<T> {
  const response = await fetch(conn.baseUrl.replace(/\/$/, "") + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${conn.token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new ApiError(response.status, data.error ?? `HTTP ${response.status}`);
  return data as T;
}

export const api = {
  harnesses: (c: Connection) => call<HarnessInfo[]>(c, "/api/harnesses"),
  sessions: (c: Connection) => call<SessionSummary[]>(c, "/api/sessions"),
  savedSessions: (c: Connection, harnessId: string, cwd?: string) =>
    call<SessionSummary[]>(
      c,
      `/api/sessions/saved?harness=${encodeURIComponent(harnessId)}${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ""}`,
    ),
  createSession: (c: Connection, body: CreateSessionBody) => call<SessionSummary>(c, "/api/sessions", body),
  openSession: (c: Connection, body: OpenSessionBody) => call<SessionSummary>(c, "/api/sessions/open", body),
  continueSession: (c: Connection, sessionId: string) => call<SessionSummary>(c, "/api/sessions/continue", { sessionId }),
  deleteSession: (c: Connection, sessionId: string) => call<{ ok: boolean }>(c, "/api/sessions/delete", { sessionId }),
  checkpointDiff: (c: Connection, sessionId: string, from: string, to: string, path: string) =>
    call<{ diff: string }>(c, `/api/checkpoint/diff?${query({ sessionId, from, to, path })}`),
  previewPorts: (c: Connection, sessionId: string) => call<PreviewPorts>(c, `/api/preview/ports?${query({ sessionId })}`),
  previewOpen: (c: Connection, port: number) => call<PreviewLink>(c, "/api/preview/open", { port }),
  secrets: (c: Connection) => call<SecretInfo[]>(c, "/api/secrets"),
  setSecret: (c: Connection, name: string, value: string) => call<SecretInfo[]>(c, "/api/secrets", { name, value }),
  deleteSecret: (c: Connection, name: string) => call<SecretInfo[]>(c, "/api/secrets/delete", { name }),
  restartHarness: (c: Connection, harnessId: string) => call<HarnessInfo[]>(c, "/api/harnesses/restart", { harnessId }),
  tailscale: (c: Connection) => call<TailscaleStatus>(c, "/api/tailscale"),
  tailscaleUp: (c: Connection, authKey?: string) => call<TailscaleStatus>(c, "/api/tailscale/up", { authKey }),
  tailscaleLogout: (c: Connection) => call<TailscaleStatus>(c, "/api/tailscale/logout", {}),
  tailscaleServe: (c: Connection, on: boolean) => call<TailscaleStatus>(c, "/api/tailscale/serve", { on }),
  dirs: (c: Connection, path?: string) =>
    call<DirListing>(c, `/api/dirs${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  files: (c: Connection, sessionId: string, path: string) =>
    call<FileListing>(c, `/api/files?${query({ sessionId, path })}`),
  file: (c: Connection, sessionId: string, path: string) =>
    call<FileContent>(c, `/api/file?${query({ sessionId, path })}`),
  gitStatus: (c: Connection, sessionId: string) => call<GitStatus>(c, `/api/git/status?${query({ sessionId })}`),
  gitDiff: (c: Connection, sessionId: string, path: string, staged: boolean) =>
    call<{ diff: string }>(c, `/api/git/diff?${query({ sessionId, path, staged: staged ? "1" : "0" })}`),
  gitStage: (c: Connection, sessionId: string, paths: string[], unstage = false) =>
    call<GitResult>(c, "/api/git/stage", { sessionId, paths, unstage }),
  gitCommit: (c: Connection, sessionId: string, message: string) =>
    call<GitResult>(c, "/api/git/commit", { sessionId, message }),
  gitPush: (c: Connection, sessionId: string) => call<GitResult>(c, "/api/git/push", { sessionId }),
};

function query(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}
