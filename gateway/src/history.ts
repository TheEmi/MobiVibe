// Keeps every session on disk, so conversations outlive the gateway and can be read at any time.
// One folder per session: meta.json (what the session list shows) and events.jsonl (its event log).
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, type WriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { SessionWorkspace, ApprovalPolicy, SeqEvent, SessionNotify } from "../../shared/protocol.ts";

export interface SessionMeta {
  sessionId: string;
  harnessId: string;
  cwd: string;
  title: string | null;
  createdAt: string;
  updatedAt: string | null;
  approvals: ApprovalPolicy;
  /** The session's captures folder (screenshots and videos), under the config folder's captures/. */
  captures?: string;
  /** The session's own branch and worktree, if it has one. */
  workspace?: SessionWorkspace | null;
  autoReview?: boolean;
  /** A reviewer session: the session it reviews. */
  reviewOf?: string | null;
  titleSet?: boolean;
  notify?: SessionNotify;
  instructions?: string | null;
}

/**
 * Session ids come from harnesses and clients: anything but a plain name (no "." or "..", no
 * slashes, not too long) becomes a hash, so an id can never point outside the sessions folder.
 */
function folderName(sessionId: string): string {
  if (/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(sessionId)) return sessionId;
  return `h-${createHash("sha256").update(sessionId).digest("hex").slice(0, 40)}`;
}

export class History {
  private readonly dir: string;
  private readonly streams = new Map<string, WriteStream>();
  private readonly metaTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(configDir: string) {
    this.dir = join(configDir, "sessions");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  /** Every saved session's metadata. */
  list(): SessionMeta[] {
    const metas: SessionMeta[] = [];
    for (const name of readdirSync(this.dir)) {
      try {
        metas.push(JSON.parse(readFileSync(join(this.dir, name, "meta.json"), "utf8")) as SessionMeta);
      } catch {
        // A folder without readable metadata: skip it rather than fail to start.
      }
    }
    return metas;
  }

  /** A session's saved events, oldest first. A line cut short by a crash is dropped. */
  events(sessionId: string): SeqEvent[] {
    const path = join(this.dir, folderName(sessionId), "events.jsonl");
    if (!existsSync(path)) return [];
    const events: SeqEvent[] = [];
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line) continue;
      try {
        events.push(JSON.parse(line) as SeqEvent);
      } catch {
        // partial last line
      }
    }
    return events;
  }

  append(sessionId: string, events: SeqEvent[]): void {
    let stream = this.streams.get(sessionId);
    if (!stream) {
      const folder = join(this.dir, folderName(sessionId));
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      stream = createWriteStream(join(folder, "events.jsonl"), { flags: "a", mode: 0o600 });
      stream.on("error", (error) => console.error(`saving session ${sessionId}: ${error.message}`));
      this.streams.set(sessionId, stream);
    }
    stream.write(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  }

  /** Save metadata soon: titles and timestamps change often while a turn streams. */
  saveMeta(meta: SessionMeta, now = false): void {
    clearTimeout(this.metaTimers.get(meta.sessionId));
    const write = () => {
      this.metaTimers.delete(meta.sessionId);
      const folder = join(this.dir, folderName(meta.sessionId));
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFile(join(folder, "meta.json"), JSON.stringify(meta, null, 2), { mode: 0o600 }).catch((error: Error) =>
        console.error(`saving session ${meta.sessionId}: ${error.message}`),
      );
    };
    if (now) write();
    else this.metaTimers.set(meta.sessionId, setTimeout(write, 1000));
  }

  delete(sessionId: string): void {
    clearTimeout(this.metaTimers.get(sessionId));
    this.metaTimers.delete(sessionId);
    this.streams.get(sessionId)?.end();
    this.streams.delete(sessionId);
    rmSync(join(this.dir, folderName(sessionId)), { recursive: true, force: true });
  }

  /** Write out pending metadata before the process exits. */
  flush(metas: SessionMeta[]): void {
    for (const meta of metas) {
      if (!this.metaTimers.has(meta.sessionId)) continue;
      clearTimeout(this.metaTimers.get(meta.sessionId));
      this.metaTimers.delete(meta.sessionId);
      const folder = join(this.dir, folderName(meta.sessionId));
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, "meta.json"), JSON.stringify(meta, null, 2), { mode: 0o600 });
    }
    for (const stream of this.streams.values()) stream.end();
  }
}
