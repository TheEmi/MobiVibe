// Wire protocol between the MobiVibe gateway and its clients (web, mobile, desktop).
// The gateway speaks ACP to harnesses and this simpler protocol to clients.
import type {
  PermissionOption,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  StopReason,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";

export type { PermissionOption, SessionConfigOption, SessionModeState, SessionUpdate, StopReason, ToolCallUpdate };

/** A harness the gateway can launch, e.g. omp or opencode, speaking ACP over stdio. */
export interface HarnessInfo {
  id: string;
  name: string;
  /** False when its command was not found on the server. */
  available: boolean;
  /** Whether its ACP process is running right now. */
  running: boolean;
  /** Whether the harness can reopen saved sessions (ACP loadSession). */
  canLoad: boolean;
  /** Whether the harness can list saved sessions (ACP session/list). */
  canList: boolean;
  /** Whether it has a sign-in command MobiVibe can run (Settings → Sign in). */
  canLogin: boolean;
  /** Open sessions on it: restarting its process closes them (they can be reopened). */
  liveSessions: number;
}

/**
 * Which permission requests the gateway answers by itself:
 * ask = none; edits = reading, searching and editing files; all = everything.
 */
export type ApprovalPolicy = "ask" | "edits" | "all";

/** Which of a session's events notify: everything, only what needs you (permissions, failures), or nothing. */
export type SessionNotify = "all" | "needs" | "off";

/** What a person can change about a session (POST /api/sessions/update). */
export interface SessionChange {
  /** A name of their own; empty goes back to the one the agent or first prompt gives. */
  title?: string;
  notify?: SessionNotify;
  /** Told to the agent with every prompt; empty for none. */
  instructions?: string;
}

export interface SessionSummary {
  sessionId: string;
  harnessId: string;
  cwd: string;
  title: string | null;
  createdAt?: string | null;
  updatedAt: string | null;
  /** Open in the gateway now: events are streaming and prompts can be sent. Otherwise it's history. */
  live: boolean;
  /** A prompt turn is in progress. */
  running: boolean;
  /** Permission requests waiting for an answer. */
  pendingPermissions: number;
  /** What the harness accepts in prompts besides text. */
  accepts: { images: boolean; files: boolean };
  approvals: ApprovalPolicy;
  /** Set when the session works on its own branch in a git worktree; absent = in the folder itself. */
  workspace?: SessionWorkspace | null;
  /** An agent reviews the changes after every turn that changed files. */
  autoReview?: boolean;
  /** Set on a reviewer session: the session whose changes it reviews. */
  reviewOf?: string | null;
  /** The title is one the person chose: the agent's own titles don't replace it. */
  titleSet?: boolean;
  notify?: SessionNotify;
  instructions?: string | null;
}

/**
 * A session's own branch: a git worktree (an extra working folder of the same repository) at
 * `dir`, on `branch`, started from `base`. The project folder itself isn't touched.
 */
export interface SessionWorkspace {
  mode: "worktree";
  /** The repository's main folder (the project the session was started in). */
  repo: string;
  /** The worktree folder. The session's cwd is this, or a subfolder of it. */
  dir: string;
  branch: string;
  /** The branch it started from, and that commit. */
  base: string;
  baseCommit: string;
  /** The files as the session started (a git tree id), when it brought uncommitted changes along. */
  startTree?: string | null;
  /** Once opened. */
  /** Once pushed for review; url is null when MobiVibe doesn't know the host's pull request page. */
  pr?: { url: string | null; number: number | null } | null;
  /** Set when the session was finished (merged, squashed, kept or discarded): the worktree is gone. */
  finished?: { action: FinishAction; at: string; commit?: string } | null;
}

export type FinishAction = "merge" | "squash" | "keep" | "discard";

/** Where new sessions work, and review settings (Settings → Git, and per session). */
export type SessionMode = "worktree" | "inplace";

/** A file in a review: what the session changed, against its base (worktree) or the last commit (in place). */
export interface ReviewFile {
  path: string;
  status: "A" | "M" | "D" | "R";
  additions: number;
  deletions: number;
  /** Unified diff; empty for binary files. */
  diff: string;
  binary: boolean;
}

export interface Review {
  /** What the changes are compared with: a branch name or "last commit". */
  against: string;
  files: ReviewFile[];
  /** Commits on the session's branch not in its base (worktree sessions). */
  commits: GitCommit[];
  /** Behind the base branch (it moved on since the session started). */
  behind: number;
}

/** A finding from a reviewer agent, or a comment you're writing. */
export interface ReviewFinding {
  path: string;
  /** Line in the new version of the file; null = about the file as a whole. */
  line: number | null;
  text: string;
  severity?: "bug" | "risk" | "nit" | "question";
}

export interface GitCommit {
  hash: string;
  short: string;
  subject: string;
  author: string;
  /** ISO date */
  date: string;
  /** Branch and tag names pointing at it. */
  refs: string[];
}

export interface GitBranch {
  name: string;
  current: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** Checked out in another worktree (a session's own branch). */
  worktree: string | null;
}

/** A pull request's state, from the git host (GitHub via gh). */
export interface PullRequestInfo {
  number: number;
  url: string;
  title: string;
  state: string;
  /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED or empty. */
  reviewDecision: string;
  checks: { name: string; status: string; conclusion: string; url: string | null }[];
  comments: { author: string; body: string; at: string; path?: string | null; line?: number | null; url?: string | null }[];
}

/** A file a turn (or a rewind) changed: Added, Modified or Deleted. */
export interface ChangedFile {
  path: string;
  status: "A" | "M" | "D";
}

/** A file attached to a prompt. Text files go to the agent as embedded files, images as images. */
export interface Attachment {
  name: string;
  mimeType: string;
  /** base64 */
  data: string;
}

/** One entry in a session's event log. The gateway numbers them with `seq`. */
export type GatewayEvent =
  /** A raw ACP session/update from the harness. */
  | { kind: "update"; update: SessionUpdate }
  /** A prompt a client sent. */
  | { kind: "prompt"; text: string; attachments?: string[]; at: number }
  /** The session's settings (model, thinking level, ...) and modes, when they change. */
  | { kind: "config"; configOptions: SessionConfigOption[]; modes: SessionModeState | null }
  /** A prompt turn finished, with the tokens it used when the harness says. */
  | { kind: "turn_end"; stopReason: StopReason; at: number; usage?: TurnUsage }
  /** The harness asks for permission to run a tool call. */
  | { kind: "permission"; requestId: string; toolCall: ToolCallUpdate; options: PermissionOption[] }
  /** A permission request was answered (optionId null = cancelled); `auto` when the session's approval policy did it. */
  | { kind: "permission_resolved"; requestId: string; optionId: string | null; auto?: boolean }
  /**
   * The files a turn changed. `before` and `after` are checkpoints (snapshots of the
   * session folder) taken around the turn; rewinding to `before` undoes the turn.
   */
  | {
      kind: "checkpoint";
      before: string;
      after: string;
      files: ChangedFile[];
      at: number;
      /** When the turn started. */
      started?: number;
      /** Files the turn's own tool calls named (relative to the session folder). */
      touched?: string[];
      /** Other sessions (titles) changed files in this folder during the turn: some changes may be theirs. */
      shared?: string[];
    }
  /** This session continues an earlier one, whose transcript the agent gets with the first prompt. */
  | { kind: "continued"; fromSessionId: string; title: string | null }
  /** Files were put back as they were at checkpoint `to`. `from` is a snapshot of what they were, to undo the rewind. */
  | {
      kind: "rewind";
      to: string;
      from: string;
      files: ChangedFile[];
      at: number;
      /** Changed files left alone because other sessions in the folder may have changed them. */
      skipped?: string[];
    }
  /** An agent reviewed the session's changes (or is reviewing them): `id` ties the updates together. */
  | {
      kind: "review";
      id: string;
      status: "running" | "done" | "failed";
      findings?: ReviewFinding[];
      summary?: string;
      reviewer?: string;
      error?: string;
      at: number;
    }
  /** The agent took a screenshot or recorded a video of an app (its browser tools). */
  | { kind: "capture"; capture: Capture }
  /** Something went wrong (harness exited, prompt failed, ...). */
  | { kind: "error"; message: string; at: number };

/** App-wide settings. */
export interface AppSettings {
  /**
   * The agents' browser tools (screenshots, videos): ask = only when you ask for one,
   * auto = whenever the agent thinks it helps, off = not offered. New and reopened sessions.
   */
  browserTools: "ask" | "auto" | "off";
  /** Which sites the browser tools may open: this machine's (dev servers), or any. */
  browserSites: "local" | "any";
  /** Screenshots and videos older than this many days are deleted; 0 keeps them. */
  captureDays: number;
  /** Where new sessions in a git repository work: their own branch (worktree), or the folder itself. */
  sessionMode: SessionMode;
  /** New sessions: an agent reviews the changes after every turn that changed files. */
  autoReview: boolean;
}

/** Tokens a turn used, as the harness reports them. */
export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
}

/** An agent's accounts and keys, and its subscription limits, for the settings and the usage panel. */
export interface AgentAccounts {
  harnessId: string;
  /** Signed-in accounts (subscriptions) and keys it sees. */
  accounts: { provider: string; label: string; kind: "login" | "key" }[];
  /** Subscription limits: how much of each window is used. */
  limits: {
    provider: string;
    account: string | null;
    label: string;
    /** 0..1 */
    used: number | null;
    resetsAt: number | null;
    status: "ok" | "warning" | "exhausted" | "unknown";
  }[];
  plan: string | null;
  error: string | null;
  checkedAt: number;
}

/** A screenshot or video an agent took with its browser tools, with the steps it ran. */
export interface Capture {
  id: string;
  kind: "screenshot" | "video";
  title: string;
  url: string;
  /** File names: the video or screenshot first, then any more screenshots. */
  files: string[];
  steps: { step: string; ok: boolean; note?: string }[];
  passed: boolean;
  consoleErrors: string[];
  at: string;
}

export interface SeqEvent {
  seq: number;
  event: GatewayEvent;
}

/** Client → gateway over the WebSocket. */
export type ClientMessage =
  /** Start receiving a session's events from after `since` (0 = from the beginning). */
  | { type: "subscribe"; sessionId: string; since: number }
  | { type: "unsubscribe"; sessionId: string }
  | { type: "prompt"; sessionId: string; text: string; attachments?: Attachment[] }
  | { type: "cancel"; sessionId: string }
  | { type: "permission"; sessionId: string; requestId: string; optionId: string | null }
  | { type: "set_config"; sessionId: string; configId: string; value: string | boolean }
  | { type: "set_mode"; sessionId: string; modeId: string }
  /** Whether this client is on screen and which session it shows: no push notifications for what you're watching. */
  | { type: "presence"; visible: boolean; sessionId: string | null }
  /** Open (or reattach to) the terminal of a session's folder. Replays recent output. */
  | { type: "term_open"; sessionId: string; cols: number; rows: number }
  | { type: "term_input"; sessionId: string; data: string }
  | { type: "term_resize"; sessionId: string; cols: number; rows: number }
  | { type: "term_close"; sessionId: string }
  /** Auto-approve rules for a session's permission requests. */
  | { type: "set_approvals"; sessionId: string; policy: ApprovalPolicy }
  /** Put the session folder's files back as they were at a checkpoint. */
  | { type: "rewind"; sessionId: string; to: string }
  /** Dictation: start a stream, send 16 kHz mono 16-bit PCM (base64) in pieces, then stop for the final text. */
  | { type: "voice_start"; id: string; lang?: string }
  | { type: "voice_audio"; id: string; data: string }
  | { type: "voice_stop"; id: string }
  | { type: "voice_cancel"; id: string };

/** An environment variable for the agents, as the settings list shows it: never the value. */
export interface SecretInfo {
  name: string;
  /** The last characters of long values, to tell keys apart. */
  hint: string | null;
  updatedAt: string;
}

/** A share link: anyone with it sees one preview port until it expires or is revoked. */
export interface PreviewShare {
  id: string;
  port: number;
  /** Path on the preview address: /__mobivibe/share/<secret>. */
  path: string;
  createdAt: string;
  expiresAt: string;
}

/** A GitHub device sign-in in progress: enter `code` at `url`. */
export interface GitHubLogin {
  host: string;
  code: string;
  url: string;
}

/** Git setup on the gateway's machine, as the settings show it. Tokens are never sent back. */
export interface GitAccounts {
  name: string;
  email: string;
  /** Whether the GitHub CLI is installed. */
  gh: boolean;
  github: { host: string; user: string; ok: boolean; active: boolean }[];
  githubLogin: GitHubLogin | null;
  /** The agents' public SSH key, to add to a git server. */
  sshKey: string | null;
  knownHosts: string[];
  /** HTTPS tokens saved for self-hosted servers. */
  tokens: { host: string; user: string }[];
}

/** Tailscale on the gateway's machine, as the settings show it. */
export interface TailscaleStatus {
  installed: boolean;
  /** system = the machine's tailscaled; own = one the gateway runs (userspace); none = no daemon available. */
  mode: "system" | "own" | "none";
  /** Tailscale's backend state (NeedsLogin, Starting, Running, Stopped, ...), or NoDaemon. */
  state: string;
  /** While signing in: the page to open. */
  authUrl?: string | null;
  /** This machine's name on the tailnet, e.g. mobivibe.tail1234.ts.net. */
  name?: string | null;
  tailnet?: string | null;
  /** Whether MobiVibe is served on the tailnet (tailscale serve). */
  serving?: boolean;
  url?: string | null;
  error: string | null;
}

/** Terminal ids of sign-in terminals: `login:<harness id>`. */
export const LOGIN_TERMINAL = "login:";

/** Gateway → client over the WebSocket. */
export type ServerMessage =
  /** Events for a session. With `reset`, discard what you have and rebuild from these. */
  | { type: "events"; sessionId: string; events: SeqEvent[]; reset?: boolean }
  /** The current list of live sessions; sent on connect and whenever it changes. */
  | { type: "sessions"; sessions: SessionSummary[] }
  | { type: "error"; message: string; sessionId?: string }
  | { type: "term_output"; sessionId: string; data: string; replay?: boolean }
  | { type: "term_exit"; sessionId: string; code: number }
  /** Dictation is getting ready: the first time, the gateway downloads the speech model. */
  | { type: "voice_status"; id: string; status: "downloading" | "loading" | "listening"; progress?: number }
  /** Recognized text so far: `text` is final, `partial` may still change. `done` after voice_stop. */
  | { type: "voice_text"; id: string; text: string; partial: string; done: boolean }
  | { type: "voice_error"; id: string; message: string };

/** REST: POST /api/sessions */
export interface CreateSessionBody {
  harnessId: string;
  cwd: string;
  approvals?: ApprovalPolicy;
  /** Default: the setting. In place for folders that aren't in a git repository. */
  mode?: SessionMode;
  /** Worktree sessions: copy the project folder's uncommitted changes in. */
  includeChanges?: boolean;
  autoReview?: boolean;
}

/** REST: POST /api/sessions/open: reopen a saved session. */
export interface OpenSessionBody {
  harnessId: string;
  sessionId: string;
  cwd: string;
}

/** REST: GET /api/dirs?path= */
export interface DirListing {
  path: string;
  parent: string | null;
  dirs: string[];
  /** Whether the folder is a git repository. */
  isGitRepo: boolean;
  /** The git repository the folder is in, and how many files have uncommitted changes. */
  repo?: { root: string; changes: number; empty?: boolean } | null;
}

/** WebSocket subprotocol. The token travels as a second subprotocol so it never appears in URLs or logs. */
export const WS_PROTOCOL = "mobivibe.v1";

/** REST: GET /api/files?sessionId=&path= — path is relative to the session folder. */
export interface FileEntry {
  name: string;
  type: "dir" | "file";
  size: number;
}
export interface FileListing {
  path: string;
  entries: FileEntry[];
}
/** REST: GET /api/file?sessionId=&path= */
export interface FileContent {
  path: string;
  size: number;
  /** null when binary or too large to show */
  text: string | null;
  reason?: "binary" | "too_large";
}

/** REST: GET /api/git/status?sessionId= */
export interface GitStatus {
  isRepo: boolean;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFile[];
}
export interface GitFile {
  path: string;
  /** Index (staged) and worktree status letters, as in `git status --porcelain`. "?" = untracked. */
  index: string;
  worktree: string;
}
/** REST: POST /api/git/stage { sessionId, paths, unstage? }, /api/git/commit { sessionId, message }, /api/git/push { sessionId } */
export interface GitResult {
  ok: boolean;
  output: string;
}

/** REST: GET /api/push/key and POST /api/push/subscribe { subscription } */
export interface PushKey {
  publicKey: string;
}

/** REST: GET /api/preview/ports?sessionId= — servers listening on the gateway's machine. */
export interface PreviewPort {
  port: number;
  /** Program name, e.g. "node" or "python3". */
  command: string;
  /** Its command line, shortened. */
  args: string;
  /** Its working folder. */
  cwd: string | null;
  /** Started from inside this session's folder: probably the app being built. */
  inSession: boolean;
}
export interface PreviewPorts {
  ports: PreviewPort[];
  /** Port of the gateway's preview proxy. */
  previewPort: number;
  /** Origin to load previews from, when the gateway knows it (config previewUrl). */
  previewUrl: string | null;
}
/** REST: POST /api/preview/open { port } → a one-time link (path on the preview origin). */
export interface PreviewLink {
  path: string;
}
