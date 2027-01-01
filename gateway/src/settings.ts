// App-wide choices made in the settings screen (not secrets: those are in secrets.ts).
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppSettings } from "../../shared/protocol.ts";

const DEFAULTS: AppSettings = { browserTools: "ask", browserSites: "local", captureDays: 30, sessionMode: "worktree", autoReview: false };

export class Settings {
  private readonly path: string;
  private values: AppSettings;

  constructor(configDir: string) {
    this.path = join(configDir, "settings.json");
    let saved: Partial<AppSettings> = {};
    if (existsSync(this.path)) {
      try {
        saved = JSON.parse(readFileSync(this.path, "utf8"));
      } catch (error) {
        console.error(`settings.json is unreadable: ${(error as Error).message}`);
      }
    }
    this.values = { ...DEFAULTS, ...saved };
  }

  get(): AppSettings {
    return { ...this.values };
  }

  set(change: Partial<AppSettings>): AppSettings {
    if (change.captureDays !== undefined) {
      const days = Number(change.captureDays);
      if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error("captureDays is a whole number of days (0 keeps them)");
      this.values.captureDays = days;
    }
    if (change.browserSites !== undefined) {
      if (!["local", "any"].includes(change.browserSites)) throw new Error("browserSites is local or any");
      this.values.browserSites = change.browserSites;
    }
    if (change.browserTools !== undefined) {
      if (!["ask", "auto", "off"].includes(change.browserTools)) throw new Error("browserTools is ask, auto or off");
      this.values.browserTools = change.browserTools;
    }
    if (change.sessionMode !== undefined) {
      if (!["worktree", "inplace"].includes(change.sessionMode)) throw new Error("sessionMode is worktree or inplace");
      this.values.sessionMode = change.sessionMode;
    }
    if (change.autoReview !== undefined) this.values.autoReview = change.autoReview === true;
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.values, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.path);
    return this.get();
  }
}
