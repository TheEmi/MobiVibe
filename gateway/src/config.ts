import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export interface HarnessDef {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface Config {
  host: string;
  port: number;
  token: string;
  tokenSource: "env" | "file" | "generated";
  configDir: string;
  /** Folder the new-session picker starts in. */
  defaultCwd: string;
  harnesses: HarnessDef[];
  /** Contact the push services see (VAPID subject): a mailto: or https: URL. */
  pushSubject: string;
  /** Built web client to serve, if it exists. */
  webDist: string;
}

/** Harnesses that speak ACP over stdio. Add your own in config.json. */
const DEFAULT_HARNESSES: HarnessDef[] = [
  { id: "omp", name: "oh-my-pi", command: "omp", args: ["acp"] },
  { id: "opencode", name: "opencode", command: "opencode", args: ["acp"] },
];

interface FileConfig {
  host?: string;
  port?: number;
  defaultCwd?: string;
  pushSubject?: string;
  /** Replaces the default harness list. */
  harnesses?: HarnessDef[];
}

export function loadConfig(): Config {
  const configDir = process.env.MOBIVIBE_CONFIG_DIR ?? join(homedir(), ".config", "mobivibe");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });

  let file: FileConfig = {};
  const configPath = join(configDir, "config.json");
  if (existsSync(configPath)) {
    file = JSON.parse(readFileSync(configPath, "utf8")) as FileConfig;
  }

  let token = process.env.MOBIVIBE_TOKEN ?? "";
  let tokenSource: Config["tokenSource"] = "env";
  if (!token) {
    const tokenPath = join(configDir, "token");
    if (existsSync(tokenPath)) {
      token = readFileSync(tokenPath, "utf8").trim();
      tokenSource = "file";
    } else {
      token = randomBytes(24).toString("hex");
      writeFileSync(tokenPath, token + "\n", { mode: 0o600 });
      tokenSource = "generated";
    }
  }
  if (!/^[A-Za-z0-9._~-]{16,}$/.test(token)) {
    throw new Error("MOBIVIBE_TOKEN must be at least 16 characters of A-Z a-z 0-9 . _ ~ -");
  }

  return {
    host: process.env.MOBIVIBE_HOST ?? file.host ?? "127.0.0.1",
    port: Number(process.env.MOBIVIBE_PORT ?? file.port ?? 8787),
    token,
    tokenSource,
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

/** Whether `command` can be run: an executable path, or a name found on PATH. */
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
