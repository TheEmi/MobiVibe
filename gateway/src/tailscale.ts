// Tailscale from the app's settings: sign in, and serve MobiVibe (and its previews) on the
// tailnet with HTTPS. Uses the machine's tailscaled if there is one; otherwise starts its own in
// userspace mode (no root, no TUN device), its state in the config folder, as in the Docker image.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { TailscaleStatus } from "../../shared/protocol.ts";
import { commandExists } from "./config.ts";

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

export class Tailscale {
  private readonly stateDir: string;
  private readonly ownSocket: string;
  private daemon: ChildProcess | null = null;
  /** The socket in use: undefined = the system default. */
  private socket: string | undefined;
  private mode: TailscaleStatus["mode"] = "none";
  /** A running `tailscale up`, waiting for the browser sign-in. */
  private login: ChildProcess | null = null;
  private authUrl: string | null = null;
  private lastError: string | null = null;

  private readonly gatewayPort: number;
  private readonly previewPort: number | null;

  constructor(configDir: string, gatewayPort: number, previewPort: number | null) {
    this.gatewayPort = gatewayPort;
    this.previewPort = previewPort;
    this.stateDir = join(configDir, "tailscale");
    this.ownSocket = join(this.stateDir, "tailscaled.sock");
  }

  /** At startup: pick the daemon, and bring ours back up if it was signed in before. */
  async init(): Promise<void> {
    if (!commandExists("tailscale")) return;
    if (await this.systemDaemonAnswers()) {
      this.mode = "system";
      return;
    }
    if (!commandExists("tailscaled")) return;
    this.mode = "own";
    if (existsSync(join(this.stateDir, "tailscaled.state"))) await this.startDaemon();
  }

  async status(): Promise<TailscaleStatus> {
    const base = { mode: this.mode, error: this.lastError };
    if (this.mode === "none") return { ...base, installed: commandExists("tailscale"), state: "NoDaemon" };
    if (this.mode === "own" && !this.daemon) return { ...base, installed: true, state: "NoDaemon" };
    const run = await this.cli(["status", "--json"]);
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(run.stdout);
    } catch {
      return { ...base, installed: true, state: "NoDaemon", error: this.lastError ?? (run.stderr.trim() || null) };
    }
    const self = json.Self ?? {};
    const name = typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : "";
    const state = String(json.BackendState ?? "NoState");
    if (state === "Running") {
      this.authUrl = null;
    }
    return {
      ...base,
      installed: true,
      state,
      authUrl: state === "Running" ? null : (this.authUrl ?? (json.AuthURL || null)),
      name: name || null,
      tailnet: json.CurrentTailnet?.Name ?? null,
      serving: state === "Running" && name ? await this.serving() : false,
      url: name ? `https://${name}` : null,
    };
  }

  /** Start signing in: resolves with the sign-in page, or when an auth key has done it. */
  async up(authKey?: string): Promise<void> {
    this.lastError = null;
    if (this.mode === "none") throw new Error("Tailscale isn't installed on the server");
    if (this.mode === "own") await this.startDaemon();
    this.login?.kill();
    const args = ["up", "--json", "--hostname=mobivibe"];
    if (this.mode === "own") args.push("--accept-dns=false");
    if (authKey) args.push(`--auth-key=${authKey}`);
    const child = spawn("tailscale", this.withSocket(args), { stdio: ["ignore", "pipe", "pipe"] });
    this.login = child;
    let out = "";
    let err = "";
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 20_000); // still waiting: the status poll picks it up
      child.stdout!.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        const match = /"AuthURL":\s*"([^"]+)"/.exec(out);
        if (match) {
          this.authUrl = match[1]!;
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr!.on("data", (chunk: Buffer) => (err += chunk.toString()));
      child.once("exit", (code) => {
        clearTimeout(timer);
        if (this.login === child) this.login = null;
        if (code === 0) return resolve();
        this.lastError = tidy(err || out) || `tailscale up exited with code ${code}`;
        reject(new Error(this.lastError));
      });
    });
  }

  async logout(): Promise<void> {
    this.login?.kill();
    this.authUrl = null;
    await this.must(["logout"]);
  }

  /** Serve MobiVibe on https://<name>/ and previews on https://<name>:<preview port>/ (or stop). */
  async serve(on: boolean): Promise<void> {
    this.lastError = null;
    if (on) {
      await this.must(["serve", "--bg", "--https=443", `http://127.0.0.1:${this.gatewayPort}`]);
      if (this.previewPort) {
        await this.must(["serve", "--bg", `--https=${this.previewPort}`, `http://127.0.0.1:${this.previewPort}`]);
      }
    } else {
      await this.cli(["serve", "--https=443", "off"]);
      if (this.previewPort) await this.cli(["serve", `--https=${this.previewPort}`, "off"]);
    }
  }

  shutdown(): void {
    this.login?.kill();
    this.daemon?.kill();
  }

  // ---- helpers -------------------------------------------------------------

  private async serving(): Promise<boolean> {
    const run = await this.cli(["serve", "status", "--json"]);
    return run.stdout.includes(`127.0.0.1:${this.gatewayPort}`);
  }

  private async systemDaemonAnswers(): Promise<boolean> {
    const run = await this.run(["status", "--json"]);
    return run.stdout.trim().startsWith("{");
  }

  private async startDaemon(): Promise<void> {
    if (this.daemon) return;
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const daemon = spawn(
      "tailscaled",
      ["--tun=userspace-networking", `--statedir=${this.stateDir}`, `--socket=${this.ownSocket}`, "--port=0"],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let log = "";
    daemon.stderr!.on("data", (chunk: Buffer) => (log = (log + chunk.toString()).slice(-4000)));
    daemon.once("exit", (code) => {
      if (this.daemon === daemon) this.daemon = null;
      if (code) {
        this.lastError = `tailscaled stopped (code ${code}): ${tidy(log).slice(-300)}`;
        console.error(`[tailscale] ${this.lastError}`);
      }
    });
    this.daemon = daemon;
    this.socket = this.ownSocket;
    // Wait for its socket to answer.
    for (let i = 0; i < 50 && this.daemon; i++) {
      if ((await this.cli(["status", "--json"])).stdout.trim().startsWith("{")) return;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  private withSocket(args: string[]): string[] {
    return this.socket ? [`--socket=${this.socket}`, ...args] : args;
  }

  private cli(args: string[]): Promise<Run> {
    return this.run(this.withSocket(args));
  }

  /** Run a tailscale command; fail with its message, and a hint when it's about permissions. */
  private async must(args: string[]): Promise<void> {
    const run = await this.cli(args);
    if (run.code === 0) return;
    let message = tidy(run.stderr || run.stdout) || `tailscale ${args[0]} failed`;
    if (/access denied|permission|operator/i.test(message) && this.mode === "system") {
      message += `\nOn the server, allow MobiVibe's user to manage Tailscale: sudo tailscale set --operator=$USER`;
    }
    this.lastError = message;
    throw new Error(message);
  }

  private run(args: string[], timeout = 15_000): Promise<Run> {
    return new Promise((resolve) => {
      const child = spawn("tailscale", args, { stdio: ["ignore", "pipe", "pipe"], timeout });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
      child.once("error", (e) => resolve({ code: -1, stdout, stderr: e.message }));
      child.once("close", (code) => resolve({ code, stdout, stderr }));
    });
  }
}

function tidy(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "").trim();
}
