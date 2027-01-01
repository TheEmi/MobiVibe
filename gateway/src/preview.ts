// Live preview: shows dev servers running on the gateway's machine (the app the agent builds) on
// any device.
//
// A second listener, the preview port, proxies to one local port at a time. It is a separate
// origin from the gateway, so the previewed app can't read the MobiVibe token, and it serves the
// app at its root, so absolute paths (/assets/..., /@vite/client) and dev-server WebSockets (hot
// reload) work. A one-time code from the authenticated API sets a cookie that picks the port.
//
// Share links let someone without MobiVibe see one port until the link expires or is revoked:
// the link sets a cookie holding the share's secret, checked on every request.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readdir, readFile, readlink } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import type { PreviewPort, PreviewShare } from "../../shared/protocol.ts";

const COOKIE = "mobivibe_preview";
const SHARE_COOKIE = "mobivibe_share";
/** The longest a share link may last. */
const MAX_SHARE_HOURS = 30 * 24;

interface Share {
  id: string;
  /** The secret in the link and the cookie. */
  token: string;
  port: number;
  host: string;
  createdAt: number;
  expiresAt: number;
}
/** How long a one-time link works. */
const CODE_TTL = 60_000;
/** How long a preview login lasts. */
const VISIT_TTL = 24 * 3600_000;

interface Target {
  port: number;
  host: string;
  expires: number;
}

export class Preview {
  readonly port: number;
  private readonly codes = new Map<string, Target>();
  private readonly visits = new Map<string, Target>();
  /** Ports never proxied: the gateway's own. */
  private readonly blocked: Set<number>;
  private readonly sharesPath: string;
  private shares: Share[] = [];
  /** Open WebSockets of share visitors, closed when their share is revoked. */
  private readonly shareSockets = new Map<string, Set<Socket>>();

  constructor(host: string, port: number, gatewayPort: number, configDir: string) {
    this.port = port;
    this.blocked = new Set([port, gatewayPort]);
    this.sharesPath = join(configDir, "preview-shares.json");
    if (existsSync(this.sharesPath)) {
      try {
        this.shares = JSON.parse(readFileSync(this.sharesPath, "utf8")) as Share[];
      } catch (error) {
        console.error(`preview-shares.json is unreadable: ${(error as Error).message}`);
      }
    }
    const server = createServer((req, res) => this.handle(req, res));
    server.on("upgrade", (req, socket, head) => this.upgrade(req, socket as Socket, head));
    server.on("error", (error) => console.error(`preview proxy on port ${port}: ${error.message}`));
    server.listen(port, host);
  }

  /** A one-time path that logs a browser in to the preview of `port`. */
  async link(port: number): Promise<string> {
    const host = await this.target(port);
    const now = Date.now();
    for (const [code, t] of this.codes) if (t.expires < now) this.codes.delete(code);
    const code = randomBytes(18).toString("base64url");
    this.codes.set(code, { port, host, expires: now + CODE_TTL });
    return `/__mobivibe/enter?code=${code}`;
  }

  /** A link anyone can use to see `port` for `hours`. */
  async share(port: number, hours: number): Promise<PreviewShare> {
    const host = await this.target(port);
    if (!Number.isFinite(hours) || hours <= 0) throw new Error("Pick how long the link lasts");
    const now = Date.now();
    const share: Share = {
      id: randomBytes(6).toString("hex"),
      token: randomBytes(24).toString("base64url"),
      port,
      host,
      createdAt: now,
      expiresAt: now + Math.min(hours, MAX_SHARE_HOURS) * 3600_000,
    };
    this.shares.push(share);
    this.saveShares();
    return view(share);
  }

  listShares(): PreviewShare[] {
    this.pruneShares();
    return this.shares.map(view);
  }

  revokeShare(id: string): void {
    this.shares = this.shares.filter((s) => s.id !== id);
    this.saveShares();
    for (const socket of this.shareSockets.get(id) ?? []) socket.destroy();
    this.shareSockets.delete(id);
  }

  /** Local servers, those started inside `cwd` first. */
  async ports(cwd: string): Promise<PreviewPort[]> {
    const found = await listeningPorts();
    return found
      .filter((p) => !this.blocked.has(p.port))
      .map((p) => ({ ...p, inSession: p.cwd !== null && (p.cwd === cwd || p.cwd.startsWith(cwd + "/")) }))
      .sort((a, b) => Number(b.inSession) - Number(a.inSession) || a.port - b.port);
  }

  /** Check a port can be previewed; the loopback address it listens on. */
  private async target(port: number): Promise<string> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Not a port number");
    if (this.blocked.has(port)) throw new Error("That's MobiVibe's own port");
    const host = await reachableHost(port);
    if (!host) throw new Error(`Nothing is listening on port ${port}`);
    return host;
  }

  /** What a request may see: its own preview login, or else a share it was given. */
  private visit(req: IncomingMessage): (Target & { shareId?: string }) | null {
    const id = cookie(req.headers.cookie, COOKIE);
    const target = id ? this.visits.get(id) : undefined;
    if (target && target.expires >= Date.now()) return target;
    const share = this.findShare(cookie(req.headers.cookie, SHARE_COOKIE));
    return share ? { port: share.port, host: share.host, expires: share.expiresAt, shareId: share.id } : null;
  }

  private findShare(token: string | null): Share | null {
    if (!token) return null;
    const share = this.shares.find((s) => s.token === token);
    return share && share.expiresAt >= Date.now() ? share : null;
  }

  private pruneShares(): void {
    const now = Date.now();
    const kept = this.shares.filter((s) => s.expiresAt >= now);
    if (kept.length !== this.shares.length) {
      this.shares = kept;
      this.saveShares();
    }
  }

  private saveShares(): void {
    const tmp = `${this.sharesPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.shares, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.sharesPath);
  }

  handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://preview");
    if (url.pathname === "/__mobivibe/ping") {
      // The client checks that previews are reachable at this address before framing one.
      res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
      res.end();
      return;
    }
    if (url.pathname.startsWith("/__mobivibe/share/")) {
      const share = this.findShare(url.pathname.slice("/__mobivibe/share/".length));
      if (!share) return page(res, 403, "This share link has expired or was turned off.");
      const secure = req.headers["x-forwarded-proto"] === "https" || (req.socket as { encrypted?: boolean }).encrypted;
      const maxAge = Math.floor((share.expiresAt - Date.now()) / 1000);
      res.writeHead(302, {
        Location: "/",
        // A share visitor never has MobiVibe's own preview login: drop one that might be stale.
        "Set-Cookie": [
          `${SHARE_COOKIE}=${share.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`,
        ],
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end();
      return;
    }
    if (url.pathname === "/__mobivibe/enter") {
      const code = url.searchParams.get("code") ?? "";
      const target = this.codes.get(code);
      this.codes.delete(code);
      if (!target || target.expires < Date.now()) return page(res, 403, "This preview link has expired. Open the preview again from MobiVibe.");
      const id = randomBytes(24).toString("base64url");
      this.visits.set(id, { ...target, expires: Date.now() + VISIT_TTL });
      const secure = req.headers["x-forwarded-proto"] === "https" || (req.socket as { encrypted?: boolean }).encrypted;
      res.writeHead(302, {
        Location: "/",
        "Set-Cookie": `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${VISIT_TTL / 1000}${secure ? "; Secure" : ""}`,
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }

    const target = this.visit(req);
    if (!target) return page(res, 401, "Open the preview from MobiVibe to see it here.");

    const upstream = request(
      {
        host: target.host,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: forwardHeaders(req, target),
      },
      (up) => {
        const headers = { ...up.headers };
        // Dev servers redirect to their own address; keep the browser on the proxy.
        if (typeof headers.location === "string") headers.location = localPath(headers.location, target.port);
        // The preview is meant to be framed by MobiVibe.
        delete headers["x-frame-options"];
        res.writeHead(up.statusCode ?? 502, headers);
        up.pipe(res);
      },
    );
    upstream.on("error", (error) => {
      if (!res.headersSent) page(res, 502, `Port ${target.port} isn't answering (${(error as NodeJS.ErrnoException).code ?? error.message}). Is the dev server still running?`);
      else res.destroy();
    });
    req.pipe(upstream);
  }

  /** WebSockets (hot reload): pass the upgrade through to the dev server. */
  upgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    const target = this.visit(req);
    if (!target) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    if (target.shareId) {
      const sockets = this.shareSockets.get(target.shareId) ?? new Set<Socket>();
      sockets.add(socket);
      this.shareSockets.set(target.shareId, sockets);
      socket.once("close", () => sockets.delete(socket));
    }
    const upstream = connect(target.port, target.host, () => {
      const headers = forwardHeaders(req, target);
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [name, value] of Object.entries(headers)) {
        for (const v of Array.isArray(value) ? value : [value]) if (v !== undefined) lines.push(`${name}: ${v}`);
      }
      upstream.write(lines.join("\r\n") + "\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  }
}

/** Request headers as the dev server expects them: addressed to localhost, without our cookie. */
function forwardHeaders(req: IncomingMessage, target: Target): Record<string, string | string[] | undefined> {
  const headers: Record<string, string | string[] | undefined> = { ...req.headers };
  const self = `localhost:${target.port}`;
  // Vite and others refuse unknown Host and Origin headers (DNS rebinding protection).
  headers.host = self;
  if (headers.origin) headers.origin = `http://${self}`;
  if (typeof headers.referer === "string") {
    try {
      const ref = new URL(headers.referer);
      headers.referer = `http://${self}${ref.pathname}${ref.search}`;
    } catch {
      delete headers.referer;
    }
  }
  const rest = (headers.cookie as string | undefined)
    ?.split(";")
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith(`${COOKIE}=`))
    .join("; ");
  if (rest) headers.cookie = rest;
  else delete headers.cookie;
  delete headers["x-forwarded-for"];
  delete headers["x-forwarded-proto"];
  delete headers["x-forwarded-host"];
  return headers;
}

function localPath(location: string, port: number): string {
  try {
    const url = new URL(location);
    if (["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].includes(url.hostname) && Number(url.port) === port) {
      return url.pathname + url.search + url.hash;
    }
  } catch {
    // already relative
  }
  return location;
}

function cookie(header: string | undefined, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

function page(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(
    `<!doctype html><meta name="viewport" content="width=device-width"><title>Preview</title>` +
      `<body style="font:16px system-ui;background:#0f1115;color:#c9d1d9;display:grid;place-items:center;height:90vh;margin:0;padding:1em;text-align:center">` +
      `<p>${message.replace(/[<>&]/g, (c) => `&#${c.charCodeAt(0)};`)}</p>`,
  );
}

/** Which loopback address the port answers on: dev servers bind 127.0.0.1, ::1 or both. */
function reachableHost(port: number): Promise<string | null> {
  const attempt = (host: string) =>
    new Promise<boolean>((resolve) => {
      const socket = connect({ host, port, timeout: 1500 }, () => {
        socket.destroy();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
      socket.on("timeout", () => {
        socket.destroy();
        resolve(false);
      });
    });
  return attempt("127.0.0.1").then(async (v4) => (v4 ? "127.0.0.1" : (await attempt("::1")) ? "::1" : null));
}

// ---- finding servers (Linux /proc) -------------------------------------------

/** TCP ports listening on this machine, with the program behind each when it's ours to see. */
async function listeningPorts(): Promise<Omit<PreviewPort, "inSession">[]> {
  const sockets = new Map<string, number>(); // socket inode → port
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const text = await readFile(file, "utf8").catch(() => "");
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols[3] !== "0A") continue; // LISTEN
      const [address, portHex] = (cols[1] ?? "").split(":");
      if (!address || !portHex || !localOrAny(address)) continue;
      sockets.set(cols[9]!, parseInt(portHex, 16));
    }
  }
  if (sockets.size === 0) return [];

  // null: a port we know isn't an app to preview.
  const found = new Map<number, Omit<PreviewPort, "inSession"> | null>();
  const pids = (await readdir("/proc").catch(() => [] as string[])).filter((name) => /^\d+$/.test(name));
  for (const pid of pids) {
    if (found.size === sockets.size) break;
    const fds = await readdir(`/proc/${pid}/fd`).catch(() => null); // other users' processes: not readable
    if (!fds) continue;
    for (const fd of fds) {
      const link = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "");
      const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
      const port = inode ? sockets.get(inode) : undefined;
      if (port === undefined || found.has(port)) continue;
      const [comm, cmdline, cwd] = await Promise.all([
        readFile(`/proc/${pid}/comm`, "utf8").catch(() => ""),
        readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => ""),
        readlink(`/proc/${pid}/cwd`).catch(() => null),
      ]);
      const argv = cmdline.split("\0").filter(Boolean);
      if (notAnApp(argv, comm.trim())) {
        found.set(port, null);
        continue;
      }
      found.set(port, {
        port,
        // The program's own name; comm can be a thread name (Node's is "node-MainThread").
        // Chromium-based programs rewrite argv[0] into their whole command line: keep the first word.
        command: (argv[0] ? shortArg(argv[0].split(" ")[0]!) : comm.trim()).slice(0, 40),
        args: cmdline.split("\0").filter(Boolean).slice(0, 4).map(shortArg).join(" ").slice(0, 120),
        cwd,
      });
    }
  }
  return [...found.values()].filter((p): p is Omit<PreviewPort, "inSession"> => p !== null);
}

/** Agent programs: their own ports are internal (a dev server an agent starts is its own process). */
const AGENT_PROGRAMS = new Set(["omp", "opencode", "claude", "codex", "gemini", "cursor-agent", "aider", "goose"]);

/**
 * Listeners that are never an app being built: automated browsers (the agents' browser tools,
 * test runners: DevTools ports) and the agent programs themselves.
 */
function notAnApp(argv: string[], comm: string): boolean {
  // Chromium rewrites argv into one string: look at the words either way.
  const words = argv.flatMap((a) => a.split(" "));
  if (words.some((w) => /^--(remote-debugging-(port|pipe)|headless|type=)/.test(w))) return true;
  if (words.some((w) => /browser-mcp\.ts$/.test(w))) return true;
  const program = (words[0] ?? comm).split("/").pop() ?? "";
  return AGENT_PROGRAMS.has(program) || AGENT_PROGRAMS.has(comm);
}

/** Bound to loopback or to every address (not to another machine's interface). */
function localOrAny(hex: string): boolean {
  return (
    hex === "00000000" || // 0.0.0.0
    hex.endsWith("7F") || // 127.x.x.x, little-endian
    /^0{32}$/.test(hex) || // ::
    hex === "00000000000000000000000001000000" || // ::1
    hex.startsWith("0000000000000000FFFF0000") // ::ffff:a.b.c.d
  );
}

function shortArg(arg: string): string {
  return arg.includes("/") ? arg.split("/").pop()! : arg;
}

function view(share: Share): PreviewShare {
  return {
    id: share.id,
    port: share.port,
    path: `/__mobivibe/share/${share.token}`,
    createdAt: new Date(share.createdAt).toISOString(),
    expiresAt: new Date(share.expiresAt).toISOString(),
  };
}
