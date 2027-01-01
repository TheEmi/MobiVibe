// Versions of a session's work: its own branch in a git worktree (so sessions don't step on each
// other or on your folder), reviewing what it changed, finishing it (merge, squash, keep, discard),
// pull requests, and the Git tab's history and branches.
import { randomBytes, createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import type {
  FinishAction,
  GitBranch,
  GitCommit,
  GitResult,
  PullRequestInfo,
  Review,
  ReviewFile,
  SessionWorkspace,
} from "../../shared/protocol.ts";
import { commandExists } from "./config.ts";
import { git, resolveInside } from "./workspace.ts";

const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];
/** Most files a review shows, and most diff text per file. */
const MAX_FILES = 300;
const MAX_FILE_DIFF = 200_000;

async function must(cwd: string, args: string[], timeout?: number, env?: Record<string, string>): Promise<string> {
  const res = await git(cwd, args, timeout, env);
  if (res.code !== 0) throw new Error((res.stderr || res.stdout).trim() || `git ${args[0]} failed`);
  return res.stdout;
}

/** The top folder of the git repository `dir` is in, or null. */
export async function repoRoot(dir: string): Promise<string | null> {
  const res = await git(dir, ["rev-parse", "--show-toplevel"]);
  return res.code === 0 ? res.stdout.trim() : null;
}

// ---- worktrees -------------------------------------------------------------

/**
 * A worktree for a new session: a folder under `root`, on a new branch from the project folder's
 * current branch. Returns it and the session's cwd (the same subfolder the project was opened in).
 */
export async function createWorktree(
  root: string,
  cwd: string,
  repo: string,
  includeChanges: boolean,
): Promise<{ workspace: SessionWorkspace; cwd: string }> {
  const head = await git(repo, ["rev-parse", "HEAD"]);
  if (head.code !== 0) throw new Error("This repository has no commits yet. Make a first commit, or start the session in the folder itself.");
  const baseCommit = head.stdout.trim();
  const branchName = (await git(repo, ["symbolic-ref", "--short", "-q", "HEAD"])).stdout.trim();
  const base = branchName || baseCommit;

  const id = randomBytes(3).toString("hex");
  const branch = `mobivibe/${id}`;
  const slug = `${basename(repo).replace(/[^A-Za-z0-9._-]/g, "_")}-${createHash("sha1").update(repo).digest("hex").slice(0, 8)}`;
  const dir = join(root, slug, id);
  mkdirSync(dirname(dir), { recursive: true });
  await must(repo, ["worktree", "add", "-b", branch, dir, baseCommit]);

  let startTree: string | null = null;
  if (includeChanges) {
    try {
      await copyChanges(repo, dir);
      startTree = await treeOf(dir);
    } catch (error) {
      await removeWorktree({ mode: "worktree", repo, dir, branch, base, baseCommit }, true);
      throw new Error(`Couldn't copy your uncommitted changes: ${(error as Error).message}`);
    }
  }
  return {
    workspace: { mode: "worktree", repo, dir, branch, base, baseCommit, startTree },
    cwd: join(dir, relative(repo, cwd)),
  };
}

/** The project folder's uncommitted changes, tracked and untracked, into a new worktree. */
async function copyChanges(repo: string, dir: string): Promise<void> {
  const patch = await must(repo, ["diff", "HEAD", "--binary", ...DIFF_FLAGS]);
  if (patch.trim()) {
    const file = join(tmpdir(), `mobivibe-${randomBytes(4).toString("hex")}.patch`);
    writeFileSync(file, patch);
    try {
      await must(dir, ["apply", "--whitespace=nowarn", file]);
    } finally {
      rmSync(file, { force: true });
    }
  }
  const untracked = (await must(repo, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
  for (const path of untracked.slice(0, 5000)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    cpSync(join(repo, path), join(dir, path), { dereference: false });
  }
}

/** Remove a session's worktree folder; the branch too when asked. */
export async function removeWorktree(ws: SessionWorkspace, deleteBranch: boolean): Promise<void> {
  if (existsSync(ws.dir)) {
    const res = await git(ws.repo, ["worktree", "remove", "--force", ws.dir]);
    if (res.code !== 0) rmSync(ws.dir, { recursive: true, force: true });
  }
  await git(ws.repo, ["worktree", "prune"]);
  if (deleteBranch) await git(ws.repo, ["branch", "-D", ws.branch]);
}

/**
 * Before a worktree goes away without finishing (the session was deleted): keep its work on the
 * branch, committed. Deletes the branch only when it has nothing of its own.
 */
export async function shelveWorktree(ws: SessionWorkspace): Promise<void> {
  if (!existsSync(ws.dir)) return;
  // Nothing beyond the uncommitted changes it started with (still in the project folder): no branch to keep.
  const head = (await git(ws.dir, ["rev-parse", "HEAD"])).stdout.trim();
  if (head === ws.baseCommit && (ws.startTree ? (await treeOf(ws.dir)) === ws.startTree : false)) {
    return removeWorktree(ws, true);
  }
  await commitAll(ws.dir, "Work in progress (saved by MobiVibe when its session was deleted)");
  const ahead = await git(ws.dir, ["rev-list", "--count", `${ws.baseCommit}..HEAD`]);
  await removeWorktree(ws, ahead.stdout.trim() === "0");
}

/** The tree id of everything in the folder as it is (tracked and untracked), without touching its index. */
async function treeOf(dir: string): Promise<string> {
  const index = join(tmpdir(), `mobivibe-index-${randomBytes(4).toString("hex")}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    await must(dir, ["read-tree", "HEAD"], undefined, env);
    await must(dir, ["add", "-A"], undefined, env);
    return (await must(dir, ["write-tree"], undefined, env)).trim();
  } finally {
    rmSync(index, { force: true });
  }
}

/** Commit everything in the folder, if anything changed. */
export async function commitAll(dir: string, message: string): Promise<boolean> {
  const status = await must(dir, ["status", "--porcelain"]);
  if (!status.trim()) return false;
  await must(dir, ["add", "-A"]);
  await must(dir, ["commit", "-q", "-m", message]);
  return true;
}

// ---- review ----------------------------------------------------------------

/** What to compare with: the base branch's merge base (worktree), or HEAD (in place). */
async function against(root: string, ws: SessionWorkspace | null): Promise<{ ref: string; label: string }> {
  if (ws) {
    const mb = await git(root, ["merge-base", ws.base, "HEAD"]);
    return { ref: mb.code === 0 ? mb.stdout.trim() : ws.baseCommit, label: ws.base.length === 40 ? ws.base.slice(0, 8) : ws.base };
  }
  const head = await git(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  // Before the first commit: everything is new (the empty tree).
  return { ref: head.code === 0 ? "HEAD" : "4b825dc642cb6eb9a060e54bf8d69288fbee4904", label: "last commit" };
}

/** Everything the session changed: committed on its branch and not yet committed. */
export async function review(root: string, ws: SessionWorkspace | null): Promise<Review> {
  const { ref, label } = await against(root, ws);
  const files: ReviewFile[] = [];

  const names = (await must(root, ["diff", "--name-status", "-z", "-M", ref])).split("\0").filter(Boolean);
  const numstat = new Map<string, [string, string]>();
  for (const line of (await must(root, ["diff", "--numstat", "-M", "-z", ref])).split("\0")) {
    const m = /^(\S+)\t(\S+)\t(.*)$/.exec(line);
    if (m && m[3]) numstat.set(m[3], [m[1]!, m[2]!]);
  }
  for (let i = 0; i < names.length && files.length < MAX_FILES; i++) {
    const code = names[i]!;
    const renamed = code.startsWith("R");
    const path = renamed ? names[i + 2]! : names[i + 1]!;
    i += renamed ? 2 : 1;
    const diff = (await git(root, ["diff", ...DIFF_FLAGS, "-M", ref, "--", ...(renamed ? [names[i - 1]!, path] : [path])])).stdout;
    const [add, del] = numstat.get(path) ?? ["0", "0"];
    files.push({
      path,
      status: renamed ? "R" : (code[0] as ReviewFile["status"]),
      additions: Number(add) || 0,
      deletions: Number(del) || 0,
      binary: add === "-",
      diff: diff.length > MAX_FILE_DIFF ? `${diff.slice(0, MAX_FILE_DIFF)}\n… (diff cut short)` : diff,
    });
  }
  // New files git doesn't know yet.
  const untracked = (await must(root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
  for (const path of untracked) {
    if (files.length >= MAX_FILES) break;
    const diff = (await git(root, ["diff", ...DIFF_FLAGS, "--no-index", "--", "/dev/null", path])).stdout;
    const binary = /^Binary files/m.test(diff);
    files.push({
      path,
      status: "A",
      additions: binary ? 0 : diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length,
      deletions: 0,
      binary,
      diff: diff.length > MAX_FILE_DIFF ? `${diff.slice(0, MAX_FILE_DIFF)}\n… (diff cut short)` : diff,
    });
  }

  let commits: GitCommit[] = [];
  let behind = 0;
  if (ws) {
    commits = await log(root, 100, `${ref}..HEAD`);
    behind = Number((await git(root, ["rev-list", "--count", `HEAD..${ws.base}`])).stdout.trim()) || 0;
  }
  return { against: label, files, commits, behind };
}

/** Put one file back as it was in what the review compares with. */
export async function revertFile(root: string, ws: SessionWorkspace | null, path: string): Promise<void> {
  checkPath(path);
  const { ref } = await against(root, ws);
  const existed = (await git(root, ["cat-file", "-e", `${ref}:${path}`])).code === 0;
  if (existed) {
    await must(root, ["checkout", ref, "--", path]);
  } else {
    await git(root, ["rm", "-q", "--cached", "--ignore-unmatch", "--", path]);
    rmSync(resolveInside(root, path, { follow: false }), { force: true });
  }
}

/** Undo one hunk (numbered from 0) of a file's changes in the working folder. */
export async function revertHunk(root: string, ws: SessionWorkspace | null, path: string, hunk: number): Promise<void> {
  checkPath(path);
  const { ref } = await against(root, ws);
  const tracked = (await git(root, ["ls-files", "--error-unmatch", "--", path])).code === 0;
  if (!tracked) {
    // A new file is one hunk: undoing it removes the file.
    rmSync(resolveInside(root, path, { follow: false }), { force: true });
    return;
  }
  const diff = (await must(root, ["diff", ...DIFF_FLAGS, ref, "--", path])).split("\n");
  const start = diff.findIndex((l) => l.startsWith("@@"));
  if (start < 0) throw new Error("Nothing to undo in this file");
  const header = diff.slice(0, start);
  const hunks: string[][] = [];
  for (const line of diff.slice(start)) {
    if (line.startsWith("@@")) hunks.push([line]);
    else hunks.at(-1)?.push(line);
  }
  const chosen = hunks[hunk];
  if (!chosen) throw new Error("That change isn't there anymore: reload the review");
  while (chosen.length && chosen.at(-1) === "") chosen.pop();
  const file = join(tmpdir(), `mobivibe-${randomBytes(4).toString("hex")}.patch`);
  writeFileSync(file, [...header, ...chosen, ""].join("\n"));
  try {
    await must(root, ["apply", "-R", "--recount", "--whitespace=nowarn", file]);
  } finally {
    rmSync(file, { force: true });
  }
}

function checkPath(path: string): void {
  if (!path || path.startsWith("/") || path.split("/").includes("..")) throw new Error("Not a path in the project");
}

// ---- finishing -------------------------------------------------------------

export class MergeConflict extends Error {
  readonly files: string[];
  constructor(base: string, files: string[]) {
    super(`The session's branch conflicts with ${base} in ${files.join(", ")}.`);
    this.files = files;
  }
}

/**
 * Finish a worktree session. merge: its commits go onto the base branch; squash: as one commit;
 * keep: the branch stays, the folder goes; discard: both go. Uncommitted work is committed first
 * (with `message`). The base branch moves forward only: a conflict is reported, not resolved.
 */
export async function finish(ws: SessionWorkspace, action: FinishAction, message: string): Promise<{ commit?: string }> {
  if (action === "discard") {
    await removeWorktree(ws, true);
    return {};
  }
  if (existsSync(ws.dir)) await commitAll(ws.dir, message || "Changes from a MobiVibe session");
  if (action === "keep") {
    await removeWorktree(ws, false);
    return {};
  }
  if (ws.base === ws.baseCommit) throw new Error("The session started from a detached commit, not a branch: keep its branch, or open a pull request.");

  // Bring the base's new commits in first, so the base only ever moves forward.
  const merged = await git(ws.dir, ["merge", "--no-edit", "-q", ws.base]);
  if (merged.code !== 0) {
    const conflicts = (await git(ws.dir, ["diff", "--name-only", "--diff-filter=U"])).stdout.split("\n").filter(Boolean);
    await git(ws.dir, ["merge", "--abort"]);
    if (conflicts.length) throw new MergeConflict(ws.base, conflicts);
    throw new Error((merged.stderr || merged.stdout).trim());
  }
  if (action === "squash") {
    const baseTip = (await must(ws.dir, ["rev-parse", ws.base])).trim();
    await must(ws.dir, ["reset", "-q", "--soft", baseTip]);
    const staged = await git(ws.dir, ["diff", "--cached", "--quiet"]);
    if (staged.code !== 0) await must(ws.dir, ["commit", "-q", "-m", message || "Changes from a MobiVibe session"]);
  }
  const tip = (await must(ws.dir, ["rev-parse", "HEAD"])).trim();
  const before = (await must(ws.dir, ["rev-parse", ws.base])).trim();
  if (tip !== before) await advance(ws, tip);
  await removeWorktree(ws, true);
  // Nothing new (the branch ended up where the base is): no commit to point at.
  return tip === before ? {} : { commit: tip };
}

/** Move the base branch forward to `tip`, in whatever folder has it checked out. */
async function advance(ws: SessionWorkspace, tip: string): Promise<void> {
  const where = await checkedOutAt(ws.repo, ws.base);
  if (where) {
    let res = await git(where, ["merge", "--ff-only", "-q", tip]);
    // Changes in that folder that are exactly what's coming in (copied into the session when it
    // started) don't need keeping: set them aside and try again. Anything different still stops it.
    if (res.code !== 0 && (await dropIdentical(where, tip))) res = await git(where, ["merge", "--ff-only", "-q", tip]);
    if (res.code !== 0) {
      throw new Error(
        `Couldn't update ${ws.base} in ${where}: ${(res.stderr || res.stdout).trim()} ` +
          "(uncommitted changes there in the same files?). Commit or stash them, then finish again.",
      );
    }
  } else {
    const old = (await must(ws.repo, ["rev-parse", ws.base])).trim();
    await must(ws.repo, ["update-ref", `refs/heads/${ws.base}`, tip, old]);
  }
}

/** Undo uncommitted changes in `dir` whose content equals `tip`'s. True if it undid all of them. */
async function dropIdentical(dir: string, tip: string): Promise<boolean> {
  const status = (await must(dir, ["status", "--porcelain", "-z", "--untracked-files=all"])).split("\0").filter(Boolean);
  if (!status.length) return false;
  const same: { path: string; untracked: boolean }[] = [];
  for (const entry of status) {
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (code.includes("R") || code.includes("C")) return false;
    // Same content = same git object id (or gone on both sides).
    const incoming = await git(dir, ["rev-parse", "-q", "--verify", `${tip}:${path}`]);
    const here = existsSync(join(dir, path)) ? await blobHash(dir, join(dir, path)) : null;
    const there = incoming.code === 0 ? incoming.stdout.trim() : null;
    if (here !== there) return false;
    same.push({ path, untracked: code === "??" });
  }
  for (const f of same) {
    if (f.untracked) rmSync(join(dir, f.path), { force: true });
    else await must(dir, ["checkout", "HEAD", "--", f.path]);
  }
  return true;
}

async function blobHash(dir: string, file: string): Promise<string> {
  return (await must(dir, ["hash-object", "--", file])).trim();
}

async function checkedOutAt(repo: string, branch: string): Promise<string | null> {
  const list = await must(repo, ["worktree", "list", "--porcelain"]);
  let path: string | null = null;
  for (const line of list.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice(9);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return null;
}

// ---- pull requests -----------------------------------------------------------

/** Push the session's branch and open a pull request (GitHub with gh), or give the host's page for one. */
export async function openPullRequest(ws: SessionWorkspace, title: string, body: string): Promise<{ url: string | null; number: number | null; created: boolean }> {
  const origin = await git(ws.dir, ["remote", "get-url", "origin"]);
  if (origin.code !== 0) throw new Error("This repository has no remote called origin to push to. Add one (git remote add origin <url>) to open pull requests.");
  await commitAll(ws.dir, title || "Changes from a MobiVibe session");
  await must(ws.dir, ["push", "-u", "origin", ws.branch], 180_000);
  const remote = (await git(ws.dir, ["remote", "get-url", "origin"])).stdout.trim();
  const host = parseRemote(remote);
  if (host?.kind === "github" && commandExists("gh") && ws.base !== ws.baseCommit) {
    const res = await runGh(ws.dir, ["pr", "create", "--base", ws.base, "--head", ws.branch, "--title", title || ws.branch, "--body", body || "Opened from MobiVibe."]);
    const url = /https:\/\/\S+\/pull\/\d+/.exec(res.stdout + res.stderr)?.[0];
    if (url) return { url, number: Number(/\/pull\/(\d+)/.exec(url)![1]), created: true };
    if (res.code !== 0 && !/already exists/.test(res.stderr)) throw new Error(res.stderr.trim() || "gh pr create failed");
    const existing = /https:\/\/\S+\/pull\/\d+/.exec(res.stderr)?.[0];
    if (existing) return { url: existing, number: Number(/\/pull\/(\d+)/.exec(existing)![1]), created: false };
  }
  // A host we don't know: the branch is pushed, the rest happens on its website.
  if (!host) return { url: null, number: null, created: false };
  return { url: compareUrl(host, ws.base, ws.branch), number: null, created: false };
}

/** A pull request's state, checks and comments (GitHub, with gh). */
export async function pullRequest(ws: SessionWorkspace): Promise<PullRequestInfo | null> {
  if (!commandExists("gh")) return null;
  const view = await runGh(ws.dir, ["pr", "view", ws.branch, "--json", "number,url,title,state,reviewDecision,statusCheckRollup,comments,reviews"]);
  if (view.code !== 0) return null;
  const pr = JSON.parse(view.stdout);
  const info: PullRequestInfo = {
    number: pr.number,
    url: pr.url,
    title: pr.title,
    state: pr.state,
    reviewDecision: pr.reviewDecision ?? "",
    checks: (pr.statusCheckRollup ?? []).map((c: Record<string, string>) => ({
      name: c.name ?? c.context ?? "check",
      status: c.status ?? c.state ?? "",
      conclusion: c.conclusion ?? (c.state === "SUCCESS" ? "SUCCESS" : c.state === "FAILURE" || c.state === "ERROR" ? "FAILURE" : ""),
      url: c.detailsUrl ?? c.targetUrl ?? null,
    })),
    comments: [
      ...(pr.comments ?? []).map((c: any) => ({ author: c.author?.login ?? "", body: c.body, at: c.createdAt, url: c.url ?? null })),
      ...(pr.reviews ?? [])
        .filter((r: any) => r.body)
        .map((r: any) => ({ author: r.author?.login ?? "", body: `${r.state === "CHANGES_REQUESTED" ? "Changes requested: " : ""}${r.body}`, at: r.submittedAt })),
    ],
  };
  // Comments on lines of code.
  const lines = await runGh(ws.dir, ["api", `repos/{owner}/{repo}/pulls/${pr.number}/comments`]);
  if (lines.code === 0) {
    for (const c of JSON.parse(lines.stdout) as any[]) {
      info.comments.push({ author: c.user?.login ?? "", body: c.body, at: c.created_at, path: c.path, line: c.line ?? c.original_line ?? null, url: c.html_url });
    }
  }
  info.comments.sort((a, b) => a.at.localeCompare(b.at));
  return info;
}

type Host = { kind: "github" | "gitlab" | "other"; web: string };

function parseRemote(url: string): Host | null {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/]+@)([^/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/.exec(url);
  if (!m) return null;
  const [, host, path] = m;
  return { kind: host === "github.com" ? "github" : /gitlab/.test(host!) ? "gitlab" : "other", web: `https://${host}/${path}` };
}

function compareUrl(host: Host, base: string, branch: string): string {
  const b = encodeURIComponent(branch);
  if (host.kind === "github") return `${host.web}/compare/${encodeURIComponent(base)}...${b}?expand=1`;
  if (host.kind === "gitlab") {
    return `${host.web}/-/merge_requests/new?merge_request[source_branch]=${b}&merge_request[target_branch]=${encodeURIComponent(base)}`;
  }
  // Gitea and Forgejo
  return `${host.web}/compare/${encodeURIComponent(base)}...${b}`;
}

function runGh(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return import("node:child_process").then(
    ({ execFile }) =>
      new Promise((done) => {
        execFile("gh", args, { cwd, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } }, (error, stdout, stderr) =>
          done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
        );
      }),
  );
}

// ---- history and branches (the Git tab) ----------------------------------------

export async function log(root: string, limit = 50, range?: string): Promise<GitCommit[]> {
  const res = await git(root, ["log", `-n${Math.min(Math.max(limit, 1), 500)}`, "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1f%D%x1e", ...(range ? [range] : [])]);
  if (res.code !== 0) return [];
  return res.stdout
    .split("\x1e")
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const [hash, short, subject, author, date, refs] = r.split("\x1f");
      return {
        hash: hash!,
        short: short!,
        subject: subject!,
        author: author!,
        date: date!,
        refs: (refs ?? "").split(", ").map((x) => x.replace(/^HEAD -> /, "")).filter(Boolean),
      };
    });
}

const HASH = /^[0-9a-f]{4,64}$/;

export async function show(root: string, hash: string): Promise<string> {
  if (!HASH.test(hash)) throw new Error("Not a commit");
  return must(root, ["show", ...DIFF_FLAGS, "--format=%B%n", hash]);
}

export async function revertCommit(root: string, hash: string): Promise<GitResult> {
  if (!HASH.test(hash)) throw new Error("Not a commit");
  const res = await git(root, ["revert", "--no-edit", hash]);
  if (res.code !== 0) {
    await git(root, ["revert", "--abort"]);
    return { ok: false, output: `Couldn't revert it cleanly: ${(res.stderr || res.stdout).trim()}` };
  }
  return { ok: true, output: res.stdout.trim() };
}

export async function branches(root: string): Promise<GitBranch[]> {
  const out = await must(root, ["for-each-ref", "refs/heads", "--format=%(refname:short)%1f%(HEAD)%1f%(upstream:short)%1f%(upstream:track)%1f%(worktreepath)"]);
  const here = (await repoRoot(root)) ?? root;
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, head, upstream, track, worktree] = line.split("\x1f");
      return {
        name: name!,
        current: head === "*",
        upstream: upstream || null,
        ahead: Number(/ahead (\d+)/.exec(track ?? "")?.[1] ?? 0),
        behind: Number(/behind (\d+)/.exec(track ?? "")?.[1] ?? 0),
        worktree: worktree && worktree !== here ? worktree : null,
      };
    });
}

export async function switchBranch(root: string, name: string, create: boolean): Promise<GitResult> {
  const ok = await git(root, ["check-ref-format", "--branch", name]);
  if (ok.code !== 0 || name.startsWith("-")) throw new Error("Not a branch name");
  const res = await git(root, ["switch", ...(create ? ["-c"] : []), name]);
  return { ok: res.code === 0, output: (res.stdout + res.stderr).trim() };
}

export async function sync(root: string, what: "pull" | "fetch" | "stash" | "unstash"): Promise<GitResult> {
  const args =
    what === "pull"
      ? ["pull", "--ff-only"]
      : what === "fetch"
        ? ["fetch", "--all", "--prune"]
        : what === "stash"
          ? ["stash", "push", "-u", "-m", "Stashed from MobiVibe"]
          : ["stash", "pop"];
  const res = await git(root, args, 180_000);
  return { ok: res.code === 0, output: (res.stdout + res.stderr).trim() };
}
