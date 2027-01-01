// Files and git inside a session's folder.
import { execFile } from "node:child_process";
import { open, readdir, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { FileContent, FileListing, GitFile, GitResult, GitStatus } from "../../shared/protocol.ts";

/** Largest file the viewer shows. */
const MAX_VIEW_BYTES = 1024 * 1024;

/** Resolve `rel` inside `root`, refusing paths that climb out of it. */
export function resolveInside(root: string, rel: string, { follow = true }: { follow?: boolean } = {}): string {
  const full = resolve(root, rel || ".");
  const back = relative(root, full);
  if (back.startsWith("..") || isAbsolute(back)) throw new Error("Path is outside the session folder");
  // A symlink in the folder may point anywhere: check where it really leads. With follow false
  // (deleting, restoring), the last part may be a link itself, as long as its folder is inside.
  const realRoot = realExisting(root);
  const real = follow ? realExisting(full) : join(realExisting(dirname(full)), basename(full));
  const realBack = relative(realRoot, real);
  if (realBack.startsWith("..") || isAbsolute(realBack)) throw new Error("Path leads outside the session folder");
  return full;
}

/** The real path of `path`, or of its nearest existing parent with the rest appended. */
function realExisting(path: string): string {
  let rest = "";
  let at = path;
  for (;;) {
    try {
      return join(realpathSync(at), rest);
    } catch {
      const up = dirname(at);
      if (up === at) return path;
      rest = join(basename(at), rest);
      at = up;
    }
  }
}

export async function listFiles(root: string, rel: string): Promise<FileListing> {
  const dir = resolveInside(root, rel);
  const dirents = await readdir(dir, { withFileTypes: true });
  const entries = await Promise.all(
    dirents
      .filter((d) => d.name !== ".git")
      .map(async (d) => {
        const full = join(dir, d.name);
        const info = await stat(full).catch(() => null); // follows symlinks; broken ones show as files
        const type = info?.isDirectory() ? ("dir" as const) : ("file" as const);
        return { name: d.name, type, size: info?.size ?? 0 };
      }),
  );
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
  return { path: relative(root, dir), entries };
}

export async function readFile(root: string, rel: string): Promise<FileContent> {
  const full = resolveInside(root, rel);
  // Only regular files: a FIFO or a device would hang the read.
  if (!(await stat(full)).isFile()) throw new Error("Not a regular file");
  const handle = await open(full, "r");
  try {
    const { size } = await handle.stat();
    const path = relative(root, full);
    if (size > MAX_VIEW_BYTES) return { path, size, text: null, reason: "too_large" };
    const buffer = Buffer.alloc(size);
    await handle.read(buffer, 0, size, 0);
    // A NUL byte early on means binary, the same test git uses.
    if (buffer.subarray(0, 8000).includes(0)) return { path, size, text: null, reason: "binary" };
    return { path, size, text: buffer.toString("utf8") };
  } finally {
    await handle.close();
  }
}

// ---- git -------------------------------------------------------------------

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Settings that keep a repository's own config from running programs when we only look at it:
 * a filesystem monitor, external diff tools and text converters. (Commit hooks still run on
 * commit, as they would in a terminal.)
 */
const SAFE_GIT = ["-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never"];

export function git(cwd: string, args: string[], timeout = 60_000, env: Record<string, string> = {}): Promise<RunResult> {
  return new Promise((done) => {
    execFile(
      "git",
      [...SAFE_GIT, ...args],
      // Never wait on a credential prompt: there is no terminal to answer it.
      { cwd, timeout, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" } },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        done({ code, stdout: String(stdout), stderr: String(stderr) || (error && !stderr ? error.message : "") });
      },
    );
  });
}

export async function gitStatus(root: string): Promise<GitStatus> {
  const result = await git(root, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]);
  const status: GitStatus = { isRepo: result.code === 0, branch: null, upstream: null, ahead: 0, behind: 0, files: [] };
  if (!status.isRepo) return status;

  const records = result.stdout.split("\0");
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (rec.startsWith("# branch.head ")) status.branch = rec.slice(14) === "(detached)" ? null : rec.slice(14);
    else if (rec.startsWith("# branch.upstream ")) status.upstream = rec.slice(18);
    else if (rec.startsWith("# branch.ab ")) {
      const [, ahead, behind] = /\+(\d+) -(\d+)/.exec(rec) ?? [];
      status.ahead = Number(ahead ?? 0);
      status.behind = Number(behind ?? 0);
    } else if (rec.startsWith("1 ") || rec.startsWith("u ")) {
      // 1 XY sub mH mI mW hH hI path   (u has more fields; the path is last either way)
      const fields = rec.split(" ");
      const xy = fields[1]!;
      status.files.push({ path: fields.slice(rec.startsWith("u ") ? 10 : 8).join(" "), index: xy[0]!, worktree: xy[1]! });
    } else if (rec.startsWith("2 ")) {
      // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
      const fields = rec.split(" ");
      const xy = fields[1]!;
      status.files.push({ path: fields.slice(9).join(" "), index: xy[0]!, worktree: xy[1]! });
      i++; // skip origPath
    } else if (rec.startsWith("? ")) {
      status.files.push({ path: rec.slice(2), index: "?", worktree: "?" });
    }
  }
  return status;
}

const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];

export async function gitDiff(root: string, path: string, staged: boolean): Promise<string> {
  resolveInside(root, path);
  const status = await gitStatus(root);
  const file = status.files.find((f) => f.path === path);
  if (file?.index === "?") {
    // Untracked: show the whole file as added. Exit code 1 just means "differs".
    return (await git(root, ["diff", ...DIFF_FLAGS, "--no-index", "--", "/dev/null", path])).stdout;
  }
  const result = await git(root, ["diff", ...DIFF_FLAGS, ...(staged ? ["--cached"] : []), "--", path]);
  if (result.code !== 0) throw new Error(result.stderr.trim() || "git diff failed");
  return result.stdout;
}

function outcome(result: RunResult): GitResult {
  return { ok: result.code === 0, output: (result.stdout + result.stderr).trim() };
}

export async function gitStage(root: string, paths: string[], unstage: boolean): Promise<GitResult> {
  for (const p of paths) resolveInside(root, p);
  if (!unstage) return outcome(await git(root, ["add", "-A", "--", ...paths]));
  const restored = await git(root, ["restore", "--staged", "--", ...paths]);
  // Before the first commit there is no HEAD to restore from.
  if (restored.code !== 0 && /could not resolve|HEAD/i.test(restored.stderr)) {
    return outcome(await git(root, ["rm", "--cached", "-r", "-q", "--", ...paths]));
  }
  return outcome(restored);
}

export async function gitCommit(root: string, message: string): Promise<GitResult> {
  if (!message.trim()) throw new Error("Write a commit message first");
  return outcome(await git(root, ["commit", "-m", message]));
}

export async function gitPush(root: string): Promise<GitResult> {
  const status = await gitStatus(root);
  const args = status.upstream ? ["push"] : ["push", "-u", "origin", "HEAD"];
  return outcome(await git(root, args, 120_000));
}

export type { GitFile };
