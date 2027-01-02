import { timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { LOGIN_TERMINAL, type AppSettings, type FinishAction, type SessionChange } from "../../shared/protocol.ts";
import type { Secrets } from "./secrets.ts";
import type { Tailscale } from "./tailscale.ts";
import type { GitAccountsService } from "./git-accounts.ts";
import type { Captures } from "./captures.ts";
import type { AgentAccountsService } from "./agent-accounts.ts";
import type { Settings } from "./settings.ts";
import {
  branches,
  log,
  MergeConflict,
  pullRequest,
  repoRoot,
  revertCommit,
  revertFile,
  revertHunk,
  review,
  show,
  switchBranch,
  sync,
} from "./versioning.ts";
import { hashToken, type Config } from "./config.ts";
import { errorMessage, type Hub, type Subscriber } from "./hub.ts";
import type { Preview } from "./preview.ts";
import type { Push } from "./push.ts";
import type { Terminals } from "./terminals.ts";
import type { Voice } from "./voice.ts";
import { git, gitCommit, gitDiff, gitPush, gitStage, gitStatus, listFiles, readFile } from "./workspace.ts";
import {
  WS_PROTOCOL,
  type ClientMessage,
  type CreateSessionBody,
  type DirListing,
  type OpenSessionBody,
  type ServerMessage,
} from "../../shared/protocol.ts";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

/** Largest JSON request body accepted. */
const MAX_BODY = 1024 * 1024;
/** Largest WebSocket message accepted: a prompt with a few attached images. */
const MAX_WS_MESSAGE = 32 * 1024 * 1024;

export interface Services {
  hub: Hub;
  terminals: Terminals;
  push: Push;
  preview: Preview | null;
  voice: Voice | null;
  secrets: Secrets;
  tailscale: Tailscale;
  gitAccounts: GitAccountsService;
  captures: Captures;
  agentAccounts: AgentAccountsService;
  settings: Settings;
}

export function startServer(config: Config, { hub, terminals, push, preview, voice, secrets, tailscale, gitAccounts, captures, agentAccounts, settings }: Services) {
  const tokenOk = (candidate: string | undefined): boolean => {
    if (!candidate) return false;
    // Compared as SHA-256 hashes: equal length, and works when only the hash is configured.
    return timingSafeEqual(hashToken(candidate), config.tokenHash);
  };

  const server = createServer((req, res) => {
    handleHttp(req, res).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { error: errorMessage(error) });
      else res.end();
    });
  });

  const hostOf = (req: IncomingMessage): string => (req.headers.host ?? "").toLowerCase();

  /** Whether a request is for the preview host name (see Config.previewHost). */
  const forPreview = (req: IncomingMessage): boolean => {
    if (!preview || !config.previewHost) return false;
    const host = hostOf(req).replace(/:\d+$/, "");
    return config.previewHost === "auto" ? isPreviewName(host) : host === config.previewHost;
  };

  /** Where the client opens previews, as seen from this request; null = the gateway's host on the preview port. */
  /**
   * "//host" (no scheme) means: the same scheme as the page, which a TLS-terminating proxy in
   * front may hide from us.
   */
  function previewUrlFor(req: IncomingMessage): string | null {
    if (config.previewUrl) return config.previewUrl;
    if (config.previewHost === "auto") {
      const host = hostOf(req);
      const name = host.replace(/:\d+$/, "");
      if (!preview || !name || isPreviewName(name)) return null;
      // tailscale serve: one name per machine, so previews are served on their own port.
      if (name.endsWith(".ts.net")) return `https://${name}:${preview.port}`;
      // Opened on a port, an address or a one-word name: previews are on the preview port.
      if (host.includes(":") || name === "localhost" || !name.includes(".") || /^[\d.]+$/.test(name)) return null;
      return `//${previewNameFor(name)}`;
    }
    return config.previewHost ? `//${config.previewHost}` : null;
  }

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (forPreview(req)) return preview!.handle(req, res);
    const url = new URL(req.url ?? "/", "http://localhost");
    // Native and desktop wrappers load the client from their own origin.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }

    if (!url.pathname.startsWith("/api/")) {
      res.setHeader("Content-Security-Policy", contentSecurityPolicy(req));
      res.setHeader("X-Frame-Options", "DENY");
      serveStatic(config.webDist, url.pathname, res);
      return;
    }

    if (url.pathname === "/api/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    const auth = req.headers.authorization;
    if (!tokenOk(auth?.startsWith("Bearer ") ? auth.slice(7) : undefined)) {
      sendJson(res, 401, { error: "Missing or wrong token" });
      return;
    }

    const route = `${req.method} ${url.pathname}`;
    try {
      switch (route) {
        case "GET /api/harnesses":
          return sendJson(res, 200, hub.harnessInfo());

        case "GET /api/sessions":
          return sendJson(res, 200, hub.allSessions());

        case "GET /api/sessions/saved": {
          const harnessId = url.searchParams.get("harness") ?? "";
          const cwd = url.searchParams.get("cwd") ?? undefined;
          return sendJson(res, 200, await hub.savedSessions(harnessId, cwd));
        }

        case "POST /api/sessions": {
          const body = (await readJson(req)) as CreateSessionBody;
          const cwd = await checkDir(body.cwd);
          return sendJson(
            res,
            200,
            await hub.createSession(body.harnessId, cwd, body.approvals, {
              mode: body.mode,
              includeChanges: body.includeChanges,
              autoReview: body.autoReview,
            }),
          );
        }

        // ---- versions: review, finishing, pull requests ----
        case "GET /api/review": {
          const { root, workspace } = await hub.gitRoot(url.searchParams.get("sessionId") ?? "");
          return sendJson(res, 200, await review(root, workspace));
        }
        case "POST /api/review/revert": {
          const body = (await readJson(req)) as { sessionId: string; path: string; hunk?: number };
          const { root, workspace } = await hub.gitRoot(body.sessionId);
          if (typeof body.hunk === "number") await revertHunk(root, workspace, body.path, body.hunk);
          else await revertFile(root, workspace, body.path);
          return sendJson(res, 200, await review(root, workspace));
        }
        case "POST /api/review/start": {
          const body = (await readJson(req)) as { sessionId: string };
          await hub.startReview(body.sessionId);
          return sendJson(res, 200, { ok: true });
        }
        case "POST /api/sessions/update": {
          const body = (await readJson(req)) as SessionChange & { sessionId: string };
          const change: SessionChange = {};
          if (typeof body.title === "string") change.title = body.title;
          if (typeof body.notify === "string") change.notify = body.notify;
          if (typeof body.instructions === "string") change.instructions = body.instructions;
          return sendJson(res, 200, hub.updateSession(body.sessionId, change));
        }
        case "POST /api/sessions/auto-review": {
          const body = (await readJson(req)) as { sessionId: string; on: boolean };
          hub.setAutoReview(body.sessionId, body.on === true);
          return sendJson(res, 200, { ok: true });
        }
        case "POST /api/sessions/finish": {
          const body = (await readJson(req)) as { sessionId: string; action: FinishAction; message?: string };
          try {
            return sendJson(res, 200, await hub.finishSession(body.sessionId, body.action, String(body.message ?? "")));
          } catch (error) {
            if (error instanceof MergeConflict) return sendJson(res, 409, { error: error.message, conflicts: error.files });
            throw error;
          }
        }
        case "POST /api/sessions/pr": {
          const body = (await readJson(req)) as { sessionId: string; title?: string; body?: string };
          return sendJson(res, 200, await hub.openPullRequest(body.sessionId, String(body.title ?? ""), String(body.body ?? "")));
        }
        case "GET /api/sessions/pr": {
          const { workspace } = await hub.gitRoot(url.searchParams.get("sessionId") ?? "");
          return sendJson(res, 200, { pr: workspace?.pr ? await pullRequest(workspace) : null });
        }

        // ---- history and branches ----
        case "GET /api/git/log": {
          const { root } = await hub.gitRoot(url.searchParams.get("sessionId") ?? "");
          return sendJson(res, 200, await log(root, Number(url.searchParams.get("limit") ?? 50)));
        }
        case "GET /api/git/show": {
          const { root } = await hub.gitRoot(url.searchParams.get("sessionId") ?? "");
          return sendJson(res, 200, { diff: await show(root, url.searchParams.get("hash") ?? "") });
        }
        case "POST /api/git/revert": {
          const body = (await readJson(req)) as { sessionId: string; hash: string };
          const { root } = await hub.gitRoot(body.sessionId);
          return sendJson(res, 200, await revertCommit(root, String(body.hash ?? "")));
        }
        case "GET /api/git/branches": {
          const { root } = await hub.gitRoot(url.searchParams.get("sessionId") ?? "");
          return sendJson(res, 200, await branches(root));
        }
        case "POST /api/git/switch": {
          const body = (await readJson(req)) as { sessionId: string; name: string; create?: boolean };
          const { root, workspace } = await hub.gitRoot(body.sessionId);
          if (workspace) return sendJson(res, 400, { error: `This session works on its own branch (${workspace.branch}).` });
          return sendJson(res, 200, await switchBranch(root, String(body.name ?? ""), body.create === true));
        }
        case "POST /api/git/sync": {
          const body = (await readJson(req)) as { sessionId: string; what: "pull" | "fetch" | "stash" | "unstash" };
          if (!["pull", "fetch", "stash", "unstash"].includes(body.what)) return sendJson(res, 400, { error: "pull, fetch, stash or unstash" });
          const { root } = await hub.gitRoot(body.sessionId);
          return sendJson(res, 200, await sync(root, body.what));
        }

        case "POST /api/sessions/open": {
          const body = (await readJson(req)) as OpenSessionBody;
          return sendJson(res, 200, await hub.openSession(body.harnessId, body.sessionId, body.cwd));
        }

        case "POST /api/sessions/continue": {
          const body = (await readJson(req)) as { sessionId: string };
          return sendJson(res, 200, await hub.continueSession(body.sessionId));
        }

        case "POST /api/sessions/close": {
          const body = (await readJson(req)) as { sessionId: string };
          return sendJson(res, 200, await hub.closeSession(body.sessionId));
        }
        case "POST /api/sessions/delete": {
          const body = (await readJson(req)) as { sessionId: string };
          hub.deleteSession(body.sessionId);
          return sendJson(res, 200, { ok: true });
        }

        case "GET /api/checkpoint/diff": {
          const p = url.searchParams;
          const diff = await hub.checkpointDiff(p.get("sessionId") ?? "", p.get("from") ?? "", p.get("to") ?? "", p.get("path") ?? "");
          return sendJson(res, 200, { diff });
        }

        // ---- agent keys and sign-in ----
        case "GET /api/secrets":
          return sendJson(res, 200, secrets.list());
        case "POST /api/secrets": {
          const body = (await readJson(req)) as { name?: unknown; value?: unknown };
          secrets.set(body.name, body.value);
          (agentAccounts.forget(), hub.restartIdleHarnesses());
          return sendJson(res, 200, secrets.list());
        }
        case "POST /api/secrets/delete": {
          const body = (await readJson(req)) as { name?: unknown };
          secrets.delete(body.name);
          (agentAccounts.forget(), hub.restartIdleHarnesses());
          return sendJson(res, 200, secrets.list());
        }
        case "POST /api/harnesses/restart": {
          const body = (await readJson(req)) as { harnessId?: unknown };
          hub.restartHarness(String(body.harnessId ?? ""));
          return sendJson(res, 200, hub.harnessInfo());
        }

        // ---- app settings, and what the agents are signed in to ----
        case "GET /api/settings":
          return sendJson(res, 200, settings.get());
        case "POST /api/settings":
          return sendJson(res, 200, settings.set((await readJson(req)) as Partial<AppSettings>));
        case "GET /api/agent-accounts":
          return sendJson(
            res,
            200,
            await agentAccounts.all(
              hub.harnessInfo().map((h) => h.id),
              url.searchParams.get("refresh") === "1",
            ),
          );

        // ---- captures (screenshots and videos the agents took) ----
        case "GET /api/captures": {
          const sessionId = url.searchParams.get("sessionId") ?? "";
          return sendJson(res, 200, captures.list(hub.capturesKey(sessionId)));
        }
        case "GET /api/captures/file": {
          const key = hub.capturesKey(url.searchParams.get("sessionId") ?? "");
          const path = captures.file(key, url.searchParams.get("name") ?? "");
          if (!path) return sendJson(res, 404, { error: "No such capture" });
          const type = path.endsWith(".png") ? "image/png" : path.endsWith(".mp4") ? "video/mp4" : path.endsWith(".webm") ? "video/webm" : "application/json";
          res.writeHead(200, { "Content-Type": type, "Content-Length": statSync(path).size, "Cache-Control": "private, max-age=86400" });
          createReadStream(path).pipe(res);
          return;
        }

        // ---- git accounts ----
        case "GET /api/git-accounts":
          return sendJson(res, 200, await gitAccounts.status());
        case "POST /api/git-accounts/identity": {
          const body = (await readJson(req)) as { name?: unknown; email?: unknown };
          await gitAccounts.setIdentity(String(body.name ?? ""), String(body.email ?? ""));
          return sendJson(res, 200, await gitAccounts.status());
        }
        case "POST /api/git-accounts/github/login": {
          const body = (await readJson(req)) as { host?: unknown };
          await gitAccounts.githubLogin(typeof body.host === "string" ? body.host : undefined);
          return sendJson(res, 200, await gitAccounts.status());
        }
        case "POST /api/git-accounts/github/cancel":
          gitAccounts.cancelGithubLogin();
          return sendJson(res, 200, await gitAccounts.status());
        case "POST /api/git-accounts/github/logout": {
          const body = (await readJson(req)) as { host?: unknown; user?: unknown };
          await gitAccounts.githubLogout(String(body.host ?? ""), String(body.user ?? ""));
          return sendJson(res, 200, await gitAccounts.status());
        }
        case "POST /api/git-accounts/ssh-key":
          await gitAccounts.createSshKey();
          return sendJson(res, 200, await gitAccounts.status());
        case "POST /api/git-accounts/trust-host": {
          const body = (await readJson(req)) as { host?: unknown };
          const fingerprints = await gitAccounts.trustHost(String(body.host ?? ""));
          return sendJson(res, 200, { ...(await gitAccounts.status()), fingerprints });
        }
        case "POST /api/git-accounts/tokens": {
          const body = (await readJson(req)) as { host?: unknown; user?: unknown; token?: unknown };
          await gitAccounts.addToken(String(body.host ?? ""), String(body.user ?? ""), String(body.token ?? ""));
          return sendJson(res, 200, await gitAccounts.status());
        }
        case "POST /api/git-accounts/tokens/delete": {
          const body = (await readJson(req)) as { host?: unknown; user?: unknown };
          await gitAccounts.removeToken(String(body.host ?? ""), String(body.user ?? ""));
          return sendJson(res, 200, await gitAccounts.status());
        }

        // ---- tailscale ----
        case "GET /api/tailscale":
          return sendJson(res, 200, await tailscale.status());
        case "POST /api/tailscale/up": {
          const body = (await readJson(req)) as { authKey?: unknown };
          await tailscale.up(typeof body.authKey === "string" && body.authKey.trim() ? body.authKey.trim() : undefined);
          return sendJson(res, 200, await tailscale.status());
        }
        case "POST /api/tailscale/logout":
          await tailscale.logout();
          return sendJson(res, 200, await tailscale.status());
        case "POST /api/tailscale/serve": {
          const body = (await readJson(req)) as { on?: unknown };
          await tailscale.serve(body.on === true);
          return sendJson(res, 200, await tailscale.status());
        }

        // ---- live preview ----
        case "GET /api/preview/ports": {
          if (!preview) return sendJson(res, 404, { error: "Live preview is turned off (previewPort: 0)." });
          return sendJson(res, 200, {
            ports: await preview.ports(sessionCwd(url)),
            previewPort: preview.port,
            previewUrl: previewUrlFor(req),
          });
        }

        case "GET /api/preview/shares":
          if (!preview) return sendJson(res, 404, { error: "Live preview is turned off (previewPort: 0)." });
          return sendJson(res, 200, preview.listShares());
        case "POST /api/preview/shares": {
          if (!preview) return sendJson(res, 404, { error: "Live preview is turned off (previewPort: 0)." });
          const body = (await readJson(req)) as { port?: unknown; hours?: unknown };
          return sendJson(res, 200, await preview.share(Number(body.port), Number(body.hours)));
        }
        case "POST /api/preview/shares/revoke": {
          if (!preview) return sendJson(res, 404, { error: "Live preview is turned off (previewPort: 0)." });
          const body = (await readJson(req)) as { id?: unknown };
          preview.revokeShare(String(body.id ?? ""));
          return sendJson(res, 200, preview.listShares());
        }
        case "POST /api/preview/open": {
          if (!preview) return sendJson(res, 404, { error: "Live preview is turned off (previewPort: 0)." });
          const body = (await readJson(req)) as { port: number };
          return sendJson(res, 200, { path: await preview.link(Number(body.port)) });
        }

        case "GET /api/dirs":
          return sendJson(res, 200, await listDirs(url.searchParams.get("path") || config.defaultCwd));
        case "POST /api/dirs": {
          // A new folder in the picker: one plain name inside an existing folder.
          const body = (await readJson(req)) as { parent?: unknown; name?: unknown };
          const name = String(body.name ?? "").trim();
          if (!name || name === "." || name === ".." || /[/\\\0]/.test(name) || name.length > 255) {
            return sendJson(res, 400, { error: "Give the folder a plain name, without slashes" });
          }
          const parent = await checkDir(String(body.parent ?? config.defaultCwd));
          const path = join(parent, name);
          if (existsSync(path)) return sendJson(res, 409, { error: `${name} already exists` });
          await mkdir(path);
          return sendJson(res, 200, await listDirs(path));
        }

        // ---- files and git, inside a session's folder ----
        case "GET /api/files":
          return sendJson(res, 200, await listFiles(sessionCwd(url), url.searchParams.get("path") ?? ""));

        case "GET /api/file":
          return sendJson(res, 200, await readFile(sessionCwd(url), url.searchParams.get("path") ?? ""));

        case "GET /api/git/status":
          return sendJson(res, 200, await gitStatus(sessionCwd(url)));

        case "GET /api/git/diff": {
          const diff = await gitDiff(sessionCwd(url), url.searchParams.get("path") ?? "", url.searchParams.get("staged") === "1");
          return sendJson(res, 200, { diff });
        }

        case "POST /api/git/stage": {
          const body = (await readJson(req)) as { sessionId: string; paths: string[]; unstage?: boolean };
          return sendJson(res, 200, await gitStage(hub.cwdOf(body.sessionId), body.paths, Boolean(body.unstage)));
        }

        case "POST /api/git/commit": {
          const body = (await readJson(req)) as { sessionId: string; message: string };
          return sendJson(res, 200, await gitCommit(hub.cwdOf(body.sessionId), body.message));
        }

        case "POST /api/git/push": {
          const body = (await readJson(req)) as { sessionId: string };
          return sendJson(res, 200, await gitPush(hub.cwdOf(body.sessionId)));
        }

        // ---- push notifications ----
        case "GET /api/push/key":
          return sendJson(res, 200, { publicKey: push.publicKey });

        case "POST /api/push/subscribe": {
          const body = (await readJson(req)) as { subscription: Parameters<Push["subscribe"]>[0] };
          push.subscribe(body.subscription);
          return sendJson(res, 200, { ok: true });
        }

        case "POST /api/push/unsubscribe": {
          const body = (await readJson(req)) as { endpoint: string };
          push.unsubscribe(body.endpoint);
          return sendJson(res, 200, { ok: true });
        }

        default:
          return sendJson(res, 404, { error: `No route for ${route}` });
      }
    } catch (error) {
      sendJson(res, 400, { error: errorMessage(error) });
    }
  }

  /**
   * What the app's pages may load: only the app's own scripts (and the dictation worklet, a blob),
   * no remote images, connections to this gateway only, frames from the preview proxy only, and
   * no framing of the app by other sites.
   */
  function contentSecurityPolicy(req: IncomingMessage): string {
    const host = req.headers.host ?? "localhost";
    const https = req.headers["x-forwarded-proto"] === "https";
    const frames: string[] = [];
    if (preview) {
      const hostname = host.replace(/:\d+$/, "");
      frames.push(`${https ? "https" : "http"}://${hostname}:${preview.port}`);
      const url = previewUrlFor(req);
      // A scheme-less source matches the page's own scheme.
      if (url) frames.push(url.startsWith("//") ? url.slice(2) : new URL(url).origin);
    }
    return [
      "default-src 'self'",
      "script-src 'self' blob:",
      // xterm.js and Solid set styles from script; inline styles can't run code.
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self'",
      // The preview address too: the client checks that it answers.
      `connect-src 'self' ws://${host} wss://${host} ${frames.join(" ")}`.trim(),
      `frame-src ${frames.length ? frames.join(" ") : "'none'"}`,
      "worker-src 'self' blob:",
      "media-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; ");
  }

  function sessionCwd(url: URL): string {
    return hub.cwdOf(url.searchParams.get("sessionId") ?? "");
  }

  // ---- WebSocket -------------------------------------------------------------

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_MESSAGE,
    // The client offers [WS_PROTOCOL, token]; we answer with WS_PROTOCOL only.
    handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });

  server.on("upgrade", (req, socket, head) => {
    if (forPreview(req)) return preview!.upgrade(req, socket as Socket, head);
    const url = new URL(req.url ?? "/", "http://localhost");
    const offered = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
    if (url.pathname !== "/ws" || !offered.includes(WS_PROTOCOL) || !offered.some(tokenOk)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws));
  });

  function onConnection(ws: WebSocket): void {
    const sub: Subscriber = {
      send(message: ServerMessage) {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
      },
    };
    hub.addListener(sub);

    // Phones drop connections silently; ping so dead sockets get closed.
    let alive = true;
    ws.on("pong", () => (alive = true));
    const heartbeat = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 30_000);

    ws.on("close", () => {
      clearInterval(heartbeat);
      hub.removeListener(sub);
      terminals.detach(sub);
      voice?.detach(sub);
    });

    ws.on("message", (data) => {
      let message: ClientMessage;
      try {
        message = JSON.parse(data.toString()) as ClientMessage;
      } catch {
        return sub.send({ type: "error", message: "Malformed message" });
      }
      handleMessage(sub, message).catch((error) =>
        sub.send({
          type: "error",
          message: errorMessage(error),
          sessionId: "sessionId" in message ? (message.sessionId ?? undefined) : undefined,
        }),
      );
    });
  }

  async function handleMessage(sub: Subscriber, message: ClientMessage): Promise<void> {
    switch (message.type) {
      case "subscribe":
        return hub.subscribe(sub, message.sessionId, message.since);
      case "unsubscribe":
        return hub.unsubscribe(sub, message.sessionId);
      case "prompt":
        return hub.prompt(message.sessionId, message.text, message.attachments);
      case "cancel":
        return hub.cancel(message.sessionId);
      case "permission":
        return hub.resolvePermission(message.sessionId, message.requestId, message.optionId);
      case "set_config":
        return hub.setConfig(message.sessionId, message.configId, message.value);
      case "set_mode":
        return hub.setMode(message.sessionId, message.modeId);
      case "presence":
        return hub.setPresence(sub, message.visible, message.sessionId);
      case "term_open": {
        if (message.sessionId.startsWith(LOGIN_TERMINAL)) {
          // A sign-in command, in the home folder. When it's done, idle agents restart to see the login.
          const command = hub.loginCommand(message.sessionId.slice(LOGIN_TERMINAL.length));
          if (!command) throw new Error("That agent has no sign-in command");
          return terminals.open(sub, message.sessionId, homedir(), message.cols, message.rows, command, () => (agentAccounts.forget(), hub.restartIdleHarnesses()));
        }
        return terminals.open(sub, message.sessionId, hub.cwdOf(message.sessionId), message.cols, message.rows);
      }
      case "term_input":
        return terminals.input(message.sessionId, message.data);
      case "term_resize":
        return terminals.resize(message.sessionId, message.cols, message.rows);
      case "term_close":
        return terminals.close(message.sessionId);
      case "set_approvals":
        return hub.setApprovals(message.sessionId, message.policy);
      case "rewind":
        return hub.rewind(message.sessionId, message.to);
      case "voice_start":
        if (!voice) return sub.send({ type: "voice_error", id: message.id, message: "Dictation is turned off on this gateway." });
        return voice.start(sub, message.id, message.lang);
      case "voice_audio":
        return voice?.audio(message.id, message.data);
      case "voice_stop":
        return voice?.stop(message.id);
      case "voice_cancel":
        return voice?.cancel(message.id);
    }
  }

  server.listen(config.port, config.host);
  return server;
}

// ---- helpers -----------------------------------------------------------------

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("Request body too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function checkDir(path: unknown): Promise<string> {
  if (typeof path !== "string" || !path.startsWith("/")) throw new Error("cwd must be an absolute path");
  const full = resolve(path);
  if (!existsSync(full) || !statSync(full).isDirectory()) throw new Error(`Not a folder: ${full}`);
  return full;
}

async function listDirs(path: string): Promise<DirListing> {
  const full = await checkDir(path);
  const entries = await readdir(full, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() || (e.isSymbolicLink() && isDir(join(full, e.name))))
    .map((e) => e.name)
    .filter((name) => !name.startsWith("."))
    .sort((a, b) => a.localeCompare(b));
  // In a repository: sessions can get their own branch, and may bring uncommitted changes along.
  const root = await repoRoot(full);
  let changes = 0;
  let empty = false;
  if (root) {
    const status = await git(root, ["status", "--porcelain"]);
    changes = status.stdout.split("\n").filter(Boolean).length;
    empty = (await git(root, ["rev-parse", "--verify", "-q", "HEAD"])).code !== 0;
  }
  return {
    path: full,
    parent: full === "/" ? null : dirname(full),
    dirs,
    isGitRepo: existsSync(join(full, ".git")),
    repo: root ? { root, changes, empty } : null,
  };
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function serveStatic(root: string, pathname: string, res: ServerResponse): void {
  if (!existsSync(root)) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("The web client is not built. Run `npm run build`, or use `npm run dev` and open the Vite URL.");
    return;
  }
  let path = normalize(join(root, decodeURIComponent(pathname)));
  if (path !== root && !path.startsWith(root + sep)) {
    res.writeHead(403).end();
    return;
  }
  // Single-page app: unknown paths get index.html.
  if (!existsSync(path) || statSync(path).isDirectory()) path = join(root, "index.html");
  const type = MIME[extname(path)] ?? "application/octet-stream";
  const immutable = path.includes(`${sep}assets${sep}`);
  res.writeHead(200, {
    "Content-Type": type,
    "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
  });
  createReadStream(path).pipe(res);
}

/**
 * The preview host name for an app host name: a sibling one level deep (code.example.com →
 * code-preview.example.com), which wildcard certificates (*.example.com) cover; preview.example.com for a bare domain.
 */
export function previewNameFor(host: string): string {
  const labels = host.split(".");
  if (labels.length <= 2) return `preview.${host}`;
  return [`${labels[0]}-preview`, ...labels.slice(1)].join(".");
}

/** Whether a host name is one that previewNameFor makes (or the older preview.<host>). */
function isPreviewName(host: string): boolean {
  return host.startsWith("preview.") || /^[^.]+-preview\./.test(host);
}
