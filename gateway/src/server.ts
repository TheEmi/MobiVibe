import { timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { Config } from "./config.ts";
import { errorMessage, type Hub, type Subscriber } from "./hub.ts";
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
/** Largest WebSocket message accepted (a long prompt fits easily). */
const MAX_WS_MESSAGE = 4 * 1024 * 1024;

export function startServer(config: Config, hub: Hub) {
  const tokenOk = (candidate: string | undefined): boolean => {
    if (!candidate) return false;
    const a = Buffer.from(candidate);
    const b = Buffer.from(config.token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const server = createServer((req, res) => {
    handleHttp(req, res).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { error: errorMessage(error) });
      else res.end();
    });
  });

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    // Native and desktop wrappers load the client from their own origin.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }

    if (!url.pathname.startsWith("/api/")) {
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
          return sendJson(res, 200, hub.liveSessions());

        case "GET /api/sessions/saved": {
          const harnessId = url.searchParams.get("harness") ?? "";
          const cwd = url.searchParams.get("cwd") ?? undefined;
          return sendJson(res, 200, await hub.savedSessions(harnessId, cwd));
        }

        case "POST /api/sessions": {
          const body = (await readJson(req)) as CreateSessionBody;
          const cwd = await checkDir(body.cwd);
          return sendJson(res, 200, await hub.createSession(body.harnessId, cwd));
        }

        case "POST /api/sessions/open": {
          const body = (await readJson(req)) as OpenSessionBody;
          return sendJson(res, 200, await hub.openSession(body.harnessId, body.sessionId, body.cwd));
        }

        case "GET /api/dirs":
          return sendJson(res, 200, await listDirs(url.searchParams.get("path") || config.defaultCwd));

        default:
          return sendJson(res, 404, { error: `No route for ${route}` });
      }
    } catch (error) {
      sendJson(res, 400, { error: errorMessage(error) });
    }
  }

  // ---- WebSocket -------------------------------------------------------------

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_MESSAGE,
    // The client offers [WS_PROTOCOL, token]; we answer with WS_PROTOCOL only.
    handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });

  server.on("upgrade", (req, socket, head) => {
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
    });

    ws.on("message", (data) => {
      let message: ClientMessage;
      try {
        message = JSON.parse(data.toString()) as ClientMessage;
      } catch {
        return sub.send({ type: "error", message: "Malformed message" });
      }
      handleMessage(sub, message).catch((error) =>
        sub.send({ type: "error", message: errorMessage(error), sessionId: "sessionId" in message ? message.sessionId : undefined }),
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
        return hub.prompt(message.sessionId, message.text);
      case "cancel":
        return hub.cancel(message.sessionId);
      case "permission":
        return hub.resolvePermission(message.sessionId, message.requestId, message.optionId);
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
  return {
    path: full,
    parent: full === "/" ? null : dirname(full),
    dirs,
    isGitRepo: existsSync(join(full, ".git")),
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
