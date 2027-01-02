import type {
  CreateSessionBody,
  DirListing,
  Capture,
  FinishAction,
  GitBranch,
  GitCommit,
  PullRequestInfo,
  Review,
  AgentAccounts,
  AppSettings,
  FileContent,
  FileListing,
  GitResult,
  GitStatus,
  HarnessInfo,
  OpenSessionBody,
  PreviewLink,
  PreviewPorts,
  PreviewShare,
  SecretInfo,
  SessionSummary,
  SessionChange,
  TailscaleStatus,
  GitAccounts,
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
  /** The rest of the error response (e.g. the conflicting files). */
  readonly data: Record<string, unknown>;
  constructor(status: number, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.data = data;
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
  if (!response.ok) throw new ApiError(response.status, data.error ?? `HTTP ${response.status}`, data);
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
  closeSession: (c: Connection, sessionId: string) =>
    call<{ deleted: boolean }>(c, "/api/sessions/close", { sessionId }),
  settings: (c: Connection) => call<AppSettings>(c, "/api/settings"),
  setSettings: (c: Connection, change: Partial<AppSettings>) => call<AppSettings>(c, "/api/settings", change),
  agentAccounts: (c: Connection, refresh = false) =>
    call<AgentAccounts[]>(c, `/api/agent-accounts${refresh ? "?refresh=1" : ""}`),
  captures: (c: Connection, sessionId: string) => call<Capture[]>(c, `/api/captures?${query({ sessionId })}`),
  /** A capture's file as a blob URL (media elements can't send the token). Revoke it when done. */
  captureFile: async (c: Connection, sessionId: string, name: string): Promise<string> => {
    const response = await fetch(`${c.baseUrl.replace(/\/$/, "")}/api/captures/file?${query({ sessionId, name })}`, {
      headers: { Authorization: `Bearer ${c.token}` },
    });
    if (!response.ok) throw new ApiError(response.status, `HTTP ${response.status}`);
    return URL.createObjectURL(await response.blob());
  },
  review: (c: Connection, sessionId: string) => call<Review>(c, `/api/review?${query({ sessionId })}`),
  revertChange: (c: Connection, sessionId: string, path: string, hunk?: number) =>
    call<Review>(c, "/api/review/revert", { sessionId, path, hunk }),
  startReview: (c: Connection, sessionId: string) => call<{ ok: boolean }>(c, "/api/review/start", { sessionId }),
  updateSession: (c: Connection, sessionId: string, change: SessionChange) =>
    call<SessionSummary>(c, "/api/sessions/update", { sessionId, ...change }),
  setAutoReview: (c: Connection, sessionId: string, on: boolean) =>
    call<{ ok: boolean }>(c, "/api/sessions/auto-review", { sessionId, on }),
  finishSession: (c: Connection, sessionId: string, action: FinishAction, message: string) =>
    call<SessionSummary>(c, "/api/sessions/finish", { sessionId, action, message }),
  openPullRequest: (c: Connection, sessionId: string, title: string, body: string) =>
    call<{ url: string | null; created: boolean }>(c, "/api/sessions/pr", { sessionId, title, body }),
  pullRequest: (c: Connection, sessionId: string) =>
    call<{ pr: PullRequestInfo | null }>(c, `/api/sessions/pr?${query({ sessionId })}`),
  gitLog: (c: Connection, sessionId: string, limit = 100) => call<GitCommit[]>(c, `/api/git/log?${query({ sessionId, limit: String(limit) })}`),
  gitShow: (c: Connection, sessionId: string, hash: string) => call<{ diff: string }>(c, `/api/git/show?${query({ sessionId, hash })}`),
  gitRevert: (c: Connection, sessionId: string, hash: string) => call<GitResult>(c, "/api/git/revert", { sessionId, hash }),
  gitBranches: (c: Connection, sessionId: string) => call<GitBranch[]>(c, `/api/git/branches?${query({ sessionId })}`),
  gitSwitch: (c: Connection, sessionId: string, name: string, create: boolean) =>
    call<GitResult>(c, "/api/git/switch", { sessionId, name, create }),
  gitSync: (c: Connection, sessionId: string, what: "pull" | "fetch" | "stash" | "unstash") =>
    call<GitResult>(c, "/api/git/sync", { sessionId, what }),
  makeDir: (c: Connection, parent: string, name: string) => call<DirListing>(c, "/api/dirs", { parent, name }),
  deleteSession: (c: Connection, sessionId: string) => call<{ ok: boolean }>(c, "/api/sessions/delete", { sessionId }),
  checkpointDiff: (c: Connection, sessionId: string, from: string, to: string, path: string) =>
    call<{ diff: string }>(c, `/api/checkpoint/diff?${query({ sessionId, from, to, path })}`),
  previewPorts: (c: Connection, sessionId: string) => call<PreviewPorts>(c, `/api/preview/ports?${query({ sessionId })}`),
  previewOpen: (c: Connection, port: number) => call<PreviewLink>(c, "/api/preview/open", { port }),
  previewShares: (c: Connection) => call<PreviewShare[]>(c, "/api/preview/shares"),
  previewShare: (c: Connection, port: number, hours: number) =>
    call<PreviewShare>(c, "/api/preview/shares", { port, hours }),
  previewRevoke: (c: Connection, id: string) => call<PreviewShare[]>(c, "/api/preview/shares/revoke", { id }),
  secrets: (c: Connection) => call<SecretInfo[]>(c, "/api/secrets"),
  setSecret: (c: Connection, name: string, value: string) => call<SecretInfo[]>(c, "/api/secrets", { name, value }),
  deleteSecret: (c: Connection, name: string) => call<SecretInfo[]>(c, "/api/secrets/delete", { name }),
  restartHarness: (c: Connection, harnessId: string) => call<HarnessInfo[]>(c, "/api/harnesses/restart", { harnessId }),
  gitAccounts: (c: Connection) => call<GitAccounts>(c, "/api/git-accounts"),
  gitIdentity: (c: Connection, name: string, email: string) => call<GitAccounts>(c, "/api/git-accounts/identity", { name, email }),
  githubLogin: (c: Connection, host?: string) => call<GitAccounts>(c, "/api/git-accounts/github/login", { host }),
  githubCancel: (c: Connection) => call<GitAccounts>(c, "/api/git-accounts/github/cancel", {}),
  githubLogout: (c: Connection, host: string, user: string) =>
    call<GitAccounts>(c, "/api/git-accounts/github/logout", { host, user }),
  createSshKey: (c: Connection) => call<GitAccounts>(c, "/api/git-accounts/ssh-key", {}),
  trustHost: (c: Connection, host: string) =>
    call<GitAccounts & { fingerprints: string[] }>(c, "/api/git-accounts/trust-host", { host }),
  addGitToken: (c: Connection, host: string, user: string, token: string) =>
    call<GitAccounts>(c, "/api/git-accounts/tokens", { host, user, token }),
  removeGitToken: (c: Connection, host: string, user: string) =>
    call<GitAccounts>(c, "/api/git-accounts/tokens/delete", { host, user }),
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
