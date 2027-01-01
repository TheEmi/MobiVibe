// Screenshots and videos the agents take of the apps they build (browser-mcp.ts). Each session
// has a captures folder; a capture is its media files plus a JSON sidecar, written last, which
// is what makes it show up: the gateway watches for sidecars and tells the session's chat.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { Capture } from "../../shared/protocol.ts";
import { which } from "./config.ts";

const KEY = /^[A-Za-z0-9_-]{1,80}$/;
const FILE = /^[A-Za-z0-9_-]{1,80}\.(png|mp4|webm|json)$/;
const SCRIPT = fileURLToPath(new URL("./browser-mcp.ts", import.meta.url));

export class Captures {
  readonly root: string;
  /** The browser the tools drive, or null when there's none (then agents don't get the tools). */
  readonly chromium: string | null;
  private readonly onCapture: (key: string, capture: Capture) => void;

  constructor(configDir: string, onCapture: (key: string, capture: Capture) => void) {
    this.root = join(configDir, "captures");
    this.onCapture = onCapture;
    this.chromium = findChromium();
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (!this.chromium) console.log("captures: no Chromium found, so agents won't get browser tools (set MOBIVIBE_CHROMIUM)");
    watch(this.root, { recursive: true }, (_event, name) => {
      const match = name && /^([^/]+)\/([^/]+)\.json$/.exec(name);
      if (!match || !KEY.test(match[1]!)) return;
      const capture = this.read(match[1]!, `${match[2]}.json`);
      if (capture) this.onCapture(match[1]!, capture);
    });
  }

  /** The MCP server that gives a session's agent the browser tools; none without a browser. */
  mcpServers(key: string, mode: "ask" | "auto" | "off", sites: "local" | "any" = "local"): McpServer[] {
    if (!this.chromium || !KEY.test(key) || mode === "off") return [];
    return [
      {
        name: "mobivibe-browser",
        command: process.execPath,
        args: [SCRIPT, "--dir", join(this.root, key), "--chromium", this.chromium, "--mode", mode, "--sites", sites],
        env: [],
      },
    ];
  }

  list(key: string): Capture[] {
    if (!KEY.test(key)) return [];
    const dir = join(this.root, key);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => this.read(key, f))
      .filter((c): c is Capture => !!c)
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  /** Delete captures older than `days` days (0: keep everything). Returns how many went. */
  sweep(days: number): number {
    if (!days || days <= 0) return 0;
    const cutoff = Date.now() - days * 24 * 3600_000;
    let removed = 0;
    for (const key of readdirSync(this.root)) {
      if (!KEY.test(key)) continue;
      const dir = join(this.root, key);
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names.filter((n) => n.endsWith(".json"))) {
        const capture = this.read(key, name);
        const at = capture ? Date.parse(capture.at) : Number.NaN;
        if (!capture || !(at < cutoff)) continue;
        for (const f of capture.files) rmSync(join(dir, f), { force: true });
        rmSync(join(dir, name), { force: true });
        removed++;
      }
    }
    return removed;
  }

  /** Delete a session's captures, with the session. */
  remove(key: string): void {
    if (KEY.test(key)) rmSync(join(this.root, key), { recursive: true, force: true });
  }

  /** The path of one capture file, or null if the name isn't one. */
  file(key: string, name: string): string | null {
    if (!KEY.test(key) || !FILE.test(name)) return null;
    const path = join(this.root, key, name);
    return existsSync(path) ? path : null;
  }

  private read(key: string, file: string): Capture | null {
    try {
      const meta = JSON.parse(readFileSync(join(this.root, key, file), "utf8")) as Capture;
      meta.files = meta.files.filter((f) => FILE.test(f));
      return meta;
    } catch {
      return null; // still being written, or not ours
    }
  }
}

function findChromium(): string | null {
  const env = process.env.MOBIVIBE_CHROMIUM;
  if (env) return env === "0" || env === "false" ? null : env;
  for (const name of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
    const path = which(name);
    if (path) return path;
  }
  return null;
}
