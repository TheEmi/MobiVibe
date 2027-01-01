// Environment variables for the agents and shells (API keys, tokens), set from the app's
// settings. Kept in the config folder, readable only by the gateway's user; values never go
// back to clients, only their names and last few characters.
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SecretInfo } from "../../shared/protocol.ts";

interface Stored {
  value: string;
  updatedAt: string;
}

/** Variables that change how programs start or where they look: not for this screen. */
const RESERVED = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "TERM", "COLORTERM", "LANG", "TZ",
  "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "NODE_OPTIONS", "NODE_PATH", "BASH_ENV", "ENV",
  "PROMPT_COMMAND", "GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  // run a program, or load code, when something starts
  "GIT_SSH_COMMAND", "GIT_SSH", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_EXEC_PATH", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT", "GIT_EDITOR", "GIT_PAGER", "EDITOR", "VISUAL", "PAGER", "BROWSER",
  "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB", "ZDOTDIR",
]);

function reserved(name: string): boolean {
  const upper = name.toUpperCase();
  return upper.startsWith("MOBIVIBE_") || RESERVED.has(upper) || /^(GIT_CONFIG_(KEY|VALUE)_\d+|DYLD_.*|LD_.*)$/.test(upper);
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_VALUE = 16 * 1024;

export class Secrets {
  private readonly path: string;
  private values: Record<string, Stored> = {};

  constructor(configDir: string) {
    this.path = join(configDir, "secrets.json");
    if (existsSync(this.path)) {
      try {
        this.values = JSON.parse(readFileSync(this.path, "utf8")) as Record<string, Stored>;
      } catch (error) {
        console.error(`secrets.json is unreadable, starting empty: ${(error as Error).message}`);
      }
    }
  }

  list(): SecretInfo[] {
    return Object.entries(this.values)
      .map(([name, { value, updatedAt }]) => ({
        name,
        // Enough to tell two keys apart, not enough to use one.
        hint: value.length >= 16 ? `…${value.slice(-4)}` : null,
        updatedAt,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  env(): Record<string, string> {
    // (Names saved before they were reserved don't go out either.)
    return Object.fromEntries(Object.entries(this.values).filter(([name]) => !reserved(name)).map(([name, { value }]) => [name, value]));
  }

  set(name: unknown, value: unknown): void {
    if (typeof name !== "string" || !NAME.test(name)) {
      throw new Error("Use letters, digits and _ for the name, not starting with a digit");
    }
    if (reserved(name)) {
      throw new Error(`${name} can't be set here`);
    }
    if (typeof value !== "string" || !value) throw new Error("Enter a value");
    if (value.length > MAX_VALUE || value.includes("\0")) throw new Error("That value is too long or has a NUL byte");
    this.values[name] = { value: value.trim(), updatedAt: new Date().toISOString() };
    this.save();
  }

  delete(name: unknown): void {
    if (typeof name !== "string" || !(name in this.values)) throw new Error("No such variable");
    delete this.values[name];
    this.save();
  }

  private save(): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.values, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }
}
