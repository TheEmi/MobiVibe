import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export interface HarnessDef {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** The command that signs in to a model provider, run in a terminal from Settings. */
  login?: string[];
}

export interface Config {
  host: string;
  port: number;
  /** The access token itself, when the gateway knows it (not when only its hash was given). */
  token: string | null;
  /** SHA-256 of the token: what requests are checked against. */
  tokenHash: Buffer;
  tokenSource: "env" | "env-hash" | "file" | "file-hash" | "generated";
  configDir: string;
  /** Where bulky data the agents work in goes (worktrees): outside the config folder, which agents may not touch. */
  dataDir: string;
  /** Folder the new-session picker starts in. */
  defaultCwd: string;
  harnesses: HarnessDef[];
  /** Contact the push services see (VAPID subject): a mailto: or https: URL. */
  pushSubject: string;
  /** Built web client to serve, if it exists. */
  webDist: string;
  /** Port of the live-preview proxy; 0 = off. */
  previewPort: number;
  /** Where devices reach the preview proxy, e.g. https://box.tailnet.ts.net:8788. Null = the gateway's host on previewPort. */
  previewUrl: string | null;
  /**
   * A host name the gateway's own port serves previews on, for setups where only one port is
   * reachable (a reverse proxy with a domain per app). "auto": when the app is opened through an
   * HTTPS proxy on a domain without a port, previews are on a sibling name (code.example.com →
   * code-preview.example.com; preview.example.com for a bare domain). A name sets it exactly.
   */
  previewHost: string | null;
  /** Dictation (TinyASR): language pack and default language; null = off. */
  voice: { model: string; lang: string } | null;
}

/** Harnesses that speak ACP over stdio. Add your own in config.json. */
const DEFAULT_HARNESSES: HarnessDef[] = [
  { id: "omp", name: "oh-my-pi", command: "omp", args: ["acp"], login: ["omp", "login"] },
  { id: "opencode", name: "opencode", command: "opencode", args: ["acp"], login: ["opencode", "auth", "login"] },
];

interface FileConfig {
  host?: string;
  port?: number;
  defaultCwd?: string;
  pushSubject?: string;
  /** Replaces the default harness list. */
  harnesses?: HarnessDef[];
  previewPort?: number;
  previewUrl?: string;
  previewHost?: string;
  /** false turns dictation off. */
  voice?: false | { model?: string; lang?: string };
}

export function loadConfig(): Config {
  const configDir = process.env.MOBIVIBE_CONFIG_DIR ?? join(homedir(), ".config", "mobivibe");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });

  let file: FileConfig = {};
  const configPath = join(configDir, "config.json");
  if (existsSync(configPath)) {
    file = JSON.parse(readFileSync(configPath, "utf8")) as FileConfig;
  }

  // The token, or only its hash (MOBIVIBE_TOKEN_HASH, or a token file holding "sha256:<hex>"):
  // with a hash, the plain token is nowhere on the machine, not in the environment or a file.
  let token: string | null = process.env.MOBIVIBE_TOKEN ?? "";
  let tokenHash: Buffer | null = null;
  let tokenSource: Config["tokenSource"] = "env";
  const envHash = process.env.MOBIVIBE_TOKEN_HASH;
  if (envHash) {
    tokenHash = parseTokenHash(envHash, "MOBIVIBE_TOKEN_HASH");
    token = null;
    tokenSource = "env-hash";
  } else if (!token) {
    const tokenPath = join(configDir, "token");
    if (existsSync(tokenPath)) {
      const saved = readFileSync(tokenPath, "utf8").trim();
      if (saved.startsWith("sha256:")) {
        tokenHash = parseTokenHash(saved, tokenPath);
        token = null;
        tokenSource = "file-hash";
      } else {
        token = saved;
        tokenSource = "file";
      }
    } else {
      token = randomBytes(24).toString("hex");
      writeFileSync(tokenPath, token + "\n", { mode: 0o600 });
      tokenSource = "generated";
    }
  }
  if (token !== null && !/^[A-Za-z0-9._~-]{16,}$/.test(token)) {
    throw new Error("MOBIVIBE_TOKEN must be at least 16 characters of A-Z a-z 0-9 . _ ~ -");
  }
  tokenHash ??= hashToken(token!);
  // Nothing the gateway starts should see it (childEnv drops MOBIVIBE_* as well).
  delete process.env.MOBIVIBE_TOKEN;

  const port = Number(process.env.MOBIVIBE_PORT ?? file.port ?? 8787);
  return {
    host: process.env.MOBIVIBE_HOST ?? file.host ?? "127.0.0.1",
    port,
    previewPort: Number(process.env.MOBIVIBE_PREVIEW_PORT ?? file.previewPort ?? port + 1),
    previewHost: (process.env.MOBIVIBE_PREVIEW_HOST ?? file.previewHost ?? "auto").toLowerCase() || null,
    previewUrl: process.env.MOBIVIBE_PREVIEW_URL ?? file.previewUrl ?? null,
    voice: file.voice === false ? null : { model: file.voice?.model ?? "en-ru-uk", lang: file.voice?.lang ?? "en" },
    token,
    tokenHash,
    tokenSource,
    dataDir:
      process.env.MOBIVIBE_DATA_DIR ?? join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "mobivibe"),
    configDir,
    defaultCwd: file.defaultCwd ?? homedir(),
    pushSubject: process.env.MOBIVIBE_PUSH_SUBJECT ?? file.pushSubject ?? "mailto:mobivibe@example.com",
    harnesses: [
      ...(file.harnesses ?? DEFAULT_HARNESSES),
      // A fake agent for trying the UI without a model: MOBIVIBE_MOCK=1
      ...(process.env.MOBIVIBE_MOCK === "1"
        ? [{ id: "mock", name: "Mock agent", command: process.execPath, args: [new URL("../dev/mock-agent.ts", import.meta.url).pathname] }]
        : []),
    ],
    webDist: new URL("../../web/dist", import.meta.url).pathname,
  };
}

/**
 * The environment for processes the gateway starts (agents, shells): its own, minus MobiVibe's
 * settings. An agent that could read the token could answer its own permission requests.
 */
/** SHA-256 of a token, as the gateway compares them. */
export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

function parseTokenHash(value: string, where: string): Buffer {
  const m = /^sha256:([0-9a-f]{64})$/i.exec(value.trim());
  if (!m) throw new Error(`${where} must be sha256:<64 hex digits> (make one with: node gateway/src/hash-token.ts)`);
  return Buffer.from(m[1]!, "hex");
}

export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("MOBIVIBE_")) env[key] = value;
  }
  return { ...env, ...agentEnv(), ...extra };
}

let agentEnv: () => Record<string, string> = () => ({});

/** Variables set in the app's settings (API keys): they go to every agent and shell started after. */
export function setAgentEnv(source: () => Record<string, string>): void {
  agentEnv = source;
}

/** Whether `command` can be run: an executable path, or a name found on PATH. */
/** The full path of a command on PATH, or null. */
export function which(command: string): string | null {
  const candidates = command.includes("/")
    ? [command]
    : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, command));
  for (const path of candidates) {
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // next
    }
  }
  return null;
}

export function commandExists(command: string): boolean {
  const candidates = command.includes("/")
    ? [command]
    : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, command));
  return candidates.some((path) => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}
