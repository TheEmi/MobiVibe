// Snapshots of a session folder, taken around every turn, so a turn's changes can be shown and undone.
//
// Each folder gets a shadow git repository under the gateway's config folder, with the session
// folder as its work tree. The project's own repository, index, branches and stashes are never
// touched, and folders that aren't git repositories get checkpoints too. The folder's .gitignore
// files apply, so node_modules and build output stay out.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ChangedFile } from "../../shared/protocol.ts";
import { resolveInside } from "./workspace.ts";

/** Ignored in every folder, on top of its own .gitignore files: things nobody wants snapshotted. */
const DEFAULT_EXCLUDES = [
  "node_modules/", ".venv/", "venv/", "__pycache__/", ".cache/", ".next/", ".nuxt/", ".svelte-kit/",
  "target/", "dist/", "build/", ".gradle/", ".DS_Store", "*.log",
];

/** A snapshot that takes longer than this is abandoned: the folder is too big to checkpoint. */
const SNAPSHOT_TIMEOUT = 60_000;

const HASH = /^[0-9a-f]{40,64}$/;

export class Checkpoints {
  private readonly dir: string;
  /** One operation at a time per shadow repository. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(configDir: string) {
    this.dir = join(configDir, "checkpoints");
  }

  /** Whether a folder gets checkpoints. Not the home folder or the root: far too big. */
  supported(cwd: string): boolean {
    return cwd !== "/" && cwd !== homedir();
  }

  /** Snapshot the folder; returns the checkpoint id. */
  snapshot(cwd: string): Promise<string> {
    return this.queue(cwd, async (git) => {
      await git(["add", "--all", "--", "."], { timeout: SNAPSHOT_TIMEOUT });
      const tree = (await git(["write-tree"])).trim();
      const parent = (await git(["rev-parse", "--verify", "--quiet", "refs/heads/checkpoints"], { allowFail: true })).trim();
      // Commits, chained on one branch, keep the snapshots from being garbage collected.
      const commit = (
        await git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", `checkpoint ${new Date().toISOString()}`])
      ).trim();
      await git(["update-ref", "refs/heads/checkpoints", commit]);
      return commit;
    });
  }

  /** Files that differ between two checkpoints. */
  changes(cwd: string, from: string, to: string): Promise<ChangedFile[]> {
    checkHash(from, to);
    return this.queue(cwd, async (git) => parseNameStatus(await git(["diff", "--name-status", "--no-renames", "-z", from, to])));
  }

  /** A unified diff of one file between two checkpoints. */
  diff(cwd: string, from: string, to: string, path: string): Promise<string> {
    checkHash(from, to);
    resolveInside(cwd, path);
    return this.queue(cwd, (git) =>
      git(["diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", from, to, "--", path]),
    );
  }

  /**
   * Put the folder's files back as they were at checkpoint `to`. Snapshots the current state
   * first and returns it, so the rewind itself can be undone.
   */
  async restore(cwd: string, to: string, only?: ReadonlySet<string>): Promise<{ from: string; files: ChangedFile[]; skipped: string[] }> {
    checkHash(to);
    const from = await this.snapshot(cwd);
    const all = await this.changes(cwd, to, from);
    // Only these files (when other sessions changed the folder too): the rest stay as they are.
    const files = only ? all.filter((f) => only.has(f.path)) : all;
    const skipped = only ? all.filter((f) => !only.has(f.path)).map((f) => f.path) : [];
    await this.queue(cwd, async (git) => {
      // Files added since `to` go away; changed and deleted ones come back.
      for (const file of files.filter((f) => f.status === "A")) {
        const full = resolveInside(cwd, file.path, { follow: false });
        await rm(full, { force: true });
        await removeEmptyParents(dirname(full), cwd);
      }
      const back = files.filter((f) => f.status !== "A").map((f) => f.path);
      if (back.length) {
        await git(["checkout", to, "--pathspec-from-file=-", "--pathspec-file-nul"], { input: back.join("\0") });
      }
    });
    return { from, files, skipped };
  }

  /** Delete a folder's snapshots (no session uses the folder any more). */
  forget(cwd: string): Promise<void> {
    const gitDir = this.gitDir(cwd);
    if (!existsSync(gitDir)) return Promise.resolve();
    const previous = this.queues.get(gitDir) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => rm(gitDir, { recursive: true, force: true }));
    this.queues.set(gitDir, next);
    return next;
  }

  private gitDir(cwd: string): string {
    return join(this.dir, createHash("sha256").update(cwd).digest("hex").slice(0, 24));
  }

  /** Run `task` with a git bound to this folder's shadow repository, after earlier tasks on it. */
  private queue<T>(cwd: string, task: (git: Git) => Promise<T>): Promise<T> {
    const gitDir = this.gitDir(cwd);
    const git: Git = (args, options) => run(["--git-dir", gitDir, "--work-tree", cwd, ...args], cwd, options);
    const previous = this.queues.get(gitDir) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      await this.init(gitDir, cwd);
      return task(git);
    });
    this.queues.set(gitDir, next);
    return next;
  }

  private async init(gitDir: string, cwd: string): Promise<void> {
    if (existsSync(join(gitDir, "HEAD"))) return;
    await mkdir(gitDir, { recursive: true, mode: 0o700 });
    await run(["init", "--quiet", "--bare", gitDir], cwd);
    const config = (key: string, value: string) => run(["--git-dir", gitDir, "config", key, value], cwd);
    await config("core.bare", "false");
    await config("core.autocrlf", "false");
    await config("core.symlinks", "true");
    await config("user.name", "MobiVibe");
    await config("user.email", "checkpoints@mobivibe.invalid");
    // The project's own local excludes apply too.
    const local = join(cwd, ".git", "info", "exclude");
    const extra = existsSync(local) ? readFileSync(local, "utf8") : "";
    await mkdir(join(gitDir, "info"), { recursive: true });
    await writeFile(join(gitDir, "info", "exclude"), `${DEFAULT_EXCLUDES.join("\n")}\n${extra}`);
    await writeFile(join(gitDir, "description"), `MobiVibe checkpoints of ${cwd}\n`);
  }
}

type Git = (args: string[], options?: RunOptions) => Promise<string>;

interface RunOptions {
  input?: string;
  timeout?: number;
  /** Resolve with "" on a non-zero exit instead of throwing. */
  allowFail?: boolean;
}

function run(args: string[], cwd: string, options: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.quotepath=off", "-c", "advice.addEmbeddedRepo=false", "-c", "core.fsmonitor=false", ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      timeout: options.timeout ?? 30_000,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) return resolve(Buffer.concat(out).toString("utf8"));
      if (options.allowFail) return resolve("");
      const why = signal ? `stopped (${signal})` : Buffer.concat(err).toString("utf8").trim();
      reject(new Error(`checkpoint: git ${args.find((a) => !a.startsWith("-") && !a.includes("/")) ?? ""} failed: ${why}`));
    });
    child.stdin.end(options.input ?? "");
  });
}

function checkHash(...ids: string[]): void {
  for (const id of ids) if (!HASH.test(id)) throw new Error("Not a checkpoint id");
}

function parseNameStatus(output: string): ChangedFile[] {
  const parts = output.split("\0").filter(Boolean);
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i]![0];
    files.push({ path: parts[i + 1]!, status: status === "A" ? "A" : status === "D" ? "D" : "M" });
  }
  return files;
}

/** After deleting a file, remove the folders it leaves empty, up to the session folder. */
async function removeEmptyParents(dir: string, root: string): Promise<void> {
  while (dir.startsWith(root + "/")) {
    try {
      await rmdir(dir);
    } catch {
      return; // not empty
    }
    dir = dirname(dir);
  }
}
