import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  methods,
  type ContentBlock,
  type PromptCapabilities,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionModeState,
  type SessionNotification,
  type ToolKind,
} from "@agentclientprotocol/sdk";
import type { Checkpoints } from "./checkpoints.ts";
import type { Captures } from "./captures.ts";
import { git } from "./workspace.ts";
import {
  createWorktree,
  finish,
  openPullRequest,
  removeWorktree,
  repoRoot,
  review,
  shelveWorktree,
} from "./versioning.ts";
import type { HarnessDef } from "./config.ts";
import { Harness, type HarnessEvents } from "./harness.ts";
import type { History, SessionMeta } from "./history.ts";
import type {
  Capture,
  FinishAction,
  Review,
  ReviewFinding,
  SessionMode,
  SessionWorkspace,
  TurnUsage,
  ApprovalPolicy,
  Attachment,
  GatewayEvent,
  HarnessInfo,
  SeqEvent,
  ServerMessage,
  SessionSummary,
  SessionNotify,
  SessionChange,
} from "../../shared/protocol.ts";

/** Most events a session keeps in memory. Clients that fall further behind get a reset. */
const MAX_EVENTS = 50_000;

/**
 * Tool kinds the "edits" policy answers by itself, when every file involved is inside the
 * session folder. Not fetch: reading a secret and fetching a URL would leak it unasked.
 */
const EDIT_KINDS: ReadonlySet<ToolKind> = new Set<ToolKind>(["read", "search", "edit", "move"]);

/**
 * Path parts that always need asking, even inside the session folder: editing them runs code
 * later (git hooks, direnv, shell startup files) or touches credentials.
 */
const SENSITIVE_PARTS = new Set([
  // run code later, or hold credentials
  ".git", ".husky", ".envrc", ".ssh", ".gnupg", ".aws", ".config", ".docker", ".kube", ".local",
  ".bashrc", ".bash_profile", ".profile", ".zshrc", ".zprofile", ".npmrc", ".netrc", ".pypirc",
  ".gitconfig", ".git-credentials", ".gitattributes", ".gitmodules", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs",
  // agents' own settings: an agent could give itself permissions, MCP servers or hooks
  ".claude", ".opencode", ".omp", ".codex", ".gemini", ".cursor", ".mcp.json", "opencode.json", "opencode.jsonc",
  // run by tools as code: build scripts, tasks, CI, hooks
  "package.json", "Makefile", "makefile", "GNUmakefile", "justfile", "Justfile", "Taskfile.yml", "Rakefile",
  ".vscode", ".idea", ".github", ".gitlab-ci.yml", ".pre-commit-config.yaml", ".devcontainer",
  "Dockerfile", "docker-compose.yml", "compose.yaml", "setup.py", "conftest.py", "build.gradle", "build.gradle.kts",
]);

/** File names that always need asking: secrets (even to read), and config files dev servers run as code. */
function sensitiveName(name: string): boolean {
  return (
    /^\.env(\..*)?$/.test(name) || // .env, .env.local, ...
    /\.(pem|key|p12|pfx)$/.test(name) ||
    /^(id_rsa|id_ed25519|id_ecdsa)/.test(name) ||
    /\.config\.(m|c)?(js|ts)x?$/.test(name) || // vite.config.ts, next.config.mjs, tailwind.config.js, ...
    /^\.(eslintrc|prettierrc|babelrc|swcrc)(\.(m|c)?js)?$/.test(name)
  );
}

export const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ["ask", "edits", "all"];

/** Anything that can receive server messages: one WebSocket client. */
export interface Subscriber {
  send(message: ServerMessage): void;
}

/** Something happened that a person should know about, if nobody is watching the session. */
export interface Attention {
  sessionId: string;
  kind: "done" | "permission" | "error";
  title: string;
  body: string;
}

interface PendingPermission {
  resolve(response: RequestPermissionResponse): void;
  /** The option ids the agent offered: an answer must be one of them. */
  options: string[];
}

class Session {
  readonly sessionId: string;
  readonly harnessId: string;
  cwd: string;
  readonly createdAt: string;
  title: string | null = null;
  updatedAt: string | null = null;
  approvals: ApprovalPolicy = "ask";
  /** Its captures folder's name. */
  captures: string;
  workspace: SessionWorkspace | null;
  autoReview: boolean;
  readonly reviewOf: string | null;
  /** The person named it: the agent's titles don't replace the name. */
  titleSet: boolean;
  notify: SessionNotify;
  /** Told to the agent with every prompt. */
  instructions: string | null;
  /** A reviewer is looking at this session's changes now. */
  reviewing = false;
  live = true;
  running = false;
  /** While a harness replays a session's history on reopen: we have it already. */
  replaying = false;
  configOptions: SessionConfigOption[] = [];
  modes: SessionModeState | null = null;
  promptCaps: PromptCapabilities = {};
  /** Tool kinds by tool call id: permission requests don't always repeat it. */
  readonly toolKinds = new Map<string, ToolKind>();
  /** Files each tool call touches, from its updates. */
  readonly toolLocations = new Map<string, string[]>();
  /** Each tool call's raw input, as the agent reported it: it may name paths the locations leave out. */
  readonly toolInputs = new Map<string, unknown>();
  /** The running turn: when it started, and the files its tool calls named. */
  turnStart = 0;
  readonly turnPaths = new Set<string>();
  /** Told to the agent with the next prompt (e.g. that files were rewound). */
  note: string | null = null;
  readonly pending = new Map<string, PendingPermission>();
  readonly subscribers = new Set<Subscriber>();
  private readonly history: History;
  /** Whether the event log has been read from disk. */
  private loaded: boolean;
  private events: SeqEvent[] = [];
  private seq = 0;
  private outbox: SeqEvent[] = [];
  private flushScheduled = false;

  constructor(meta: Omit<SessionMeta, "createdAt"> & { createdAt?: string }, history: History, saved = false) {
    this.sessionId = meta.sessionId;
    this.harnessId = meta.harnessId;
    this.cwd = meta.cwd;
    this.title = meta.title;
    this.createdAt = meta.createdAt ?? new Date().toISOString();
    this.updatedAt = meta.updatedAt;
    this.approvals = meta.approvals;
    this.captures = meta.captures ?? randomUUID();
    this.workspace = meta.workspace ?? null;
    this.autoReview = meta.autoReview ?? false;
    this.reviewOf = meta.reviewOf ?? null;
    this.titleSet = meta.titleSet ?? false;
    this.notify = meta.notify ?? "all";
    this.instructions = meta.instructions ?? null;
    this.history = history;
    this.loaded = !saved;
    this.live = !saved;
  }

  meta(): SessionMeta {
    return {
      sessionId: this.sessionId,
      harnessId: this.harnessId,
      cwd: this.cwd,
      title: this.title,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      approvals: this.approvals,
      captures: this.captures,
      workspace: this.workspace,
      autoReview: this.autoReview,
      reviewOf: this.reviewOf,
      titleSet: this.titleSet,
      notify: this.notify,
      instructions: this.instructions,
    };
  }

  save(now = false): void {
    this.history.saveMeta(this.meta(), now);
  }

  summary(): SessionSummary {
    return {
      sessionId: this.sessionId,
      harnessId: this.harnessId,
      cwd: this.cwd,
      title: this.title,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      live: this.live,
      running: this.running,
      pendingPermissions: this.pending.size,
      accepts: { images: Boolean(this.promptCaps.image), files: true },
      approvals: this.approvals,
      workspace: this.workspace,
      autoReview: this.autoReview,
      reviewOf: this.reviewOf,
      titleSet: this.titleSet,
      notify: this.notify,
      instructions: this.instructions,
    };
  }

  /** Read a saved session's events from disk, the first time they're needed. */
  load(): void {
    if (this.loaded) return;
    this.loaded = true;
    const saved = this.history.events(this.sessionId);
    this.events = saved.slice(-MAX_EVENTS);
    this.seq = saved.at(-1)?.seq ?? 0;
  }

  hasCapture(id: string): boolean {
    return this.events.some((e) => e.event.kind === "capture" && e.event.capture.id === id);
  }

  /** Whether nothing was ever asked in this session. */
  /** The project folder, for people: a worktree session's repository rather than its worktree. */
  get place(): string {
    return this.workspace?.repo ?? this.cwd;
  }

  get empty(): boolean {
    this.load();
    return !this.events.some((e) => ["prompt", "continued", "capture"].includes(e.event.kind));
  }

  /** Text of the agent's most recent message. */
  lastAgentText(): string {
    let text = "";
    for (let i = this.events.length - 1; i >= 0; i--) {
      const event = this.events[i]!.event;
      if (event.kind === "prompt") break;
      if (event.kind !== "update") continue;
      const update = event.update;
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") text = update.content.text + text;
      else if (text) break;
    }
    return text;
  }

  /** The conversation as plain text, its last `limit` characters: to brief a new session. */
  transcript(limit: number): string {
    const parts: string[] = [];
    let agent = "";
    const flushAgent = () => {
      if (agent.trim()) parts.push(`Agent: ${agent.trim()}`);
      agent = "";
    };
    for (const { event } of this.events) {
      if (event.kind === "prompt") {
        flushAgent();
        parts.push(`User: ${event.text}`);
      } else if (event.kind === "update") {
        const u = event.update;
        if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") agent += u.content.text;
        else if (u.sessionUpdate === "user_message_chunk" && u.content.type === "text") {
          flushAgent();
          parts.push(`User: ${u.content.text}`);
        } else if (u.sessionUpdate === "tool_call") {
          flushAgent();
          parts.push(`(tool: ${u.title})`);
        }
      }
    }
    flushAgent();
    const text = parts.join("\n\n");
    return text.length > limit ? `…${text.slice(-limit)}` : text;
  }

  /** Whether any prompt was sent yet. */
  /** This session's checkpoint and rewind events since `at`. */
  turnsSince(at: number): Extract<GatewayEvent, { kind: "checkpoint" | "rewind" }>[] {
    this.load();
    return this.events
      .map((e) => e.event)
      .filter((e): e is Extract<GatewayEvent, { kind: "checkpoint" | "rewind" }> => (e.kind === "checkpoint" || e.kind === "rewind") && (e.kind === "checkpoint" ? (e.started ?? e.at) : e.at) >= at);
  }

  /** The checkpoint or rewind event that snapshot `id` came from (its "before", or a rewind's "from"). */
  eventFor(id: string): Extract<GatewayEvent, { kind: "checkpoint" | "rewind" }> | null {
    this.load();
    for (const { event } of this.events) {
      if (event.kind === "checkpoint" && event.before === id) return event;
      if (event.kind === "rewind" && event.from === id) return event;
    }
    return null;
  }

  hasPrompts(): boolean {
    return this.events.some((e) => e.event.kind === "prompt");
  }

  /** The text of the first prompt, if any. */
  firstPrompt(): string | null {
    this.load();
    for (const { event } of this.events) if (event.kind === "prompt") return event.text;
    return null;
  }

  pushConfig(): void {
    this.push({ kind: "config", configOptions: this.configOptions, modes: this.modes });
  }

  push(event: GatewayEvent): void {
    this.load();
    const entry = { seq: ++this.seq, event };
    this.events.push(entry);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.updatedAt = new Date().toISOString();
    // Token chunks arrive many per second: send them in one message per tick.
    this.outbox.push(entry);
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      setImmediate(() => this.flush());
    }
  }

  flush(): void {
    this.flushScheduled = false;
    const events = this.outbox;
    this.outbox = [];
    if (events.length === 0) return;
    this.history.append(this.sessionId, events);
    this.save();
    for (const sub of this.subscribers) sub.send({ type: "events", sessionId: this.sessionId, events });
  }

  /** Send everything after `since` to one subscriber, or a reset if it fell too far behind. */
  replay(sub: Subscriber, since: number): void {
    this.load();
    // Events still in the outbox reach this subscriber when the outbox flushes.
    const queued = this.outbox.length ? this.outbox[0]!.seq : this.seq + 1;
    const first = this.events[0]?.seq ?? this.seq + 1;
    const reset = since < first - 1 || since > this.seq;
    const from = reset ? 0 : since;
    const events = this.events.filter((e) => e.seq > from && e.seq < queued);
    sub.send({ type: "events", sessionId: this.sessionId, events, reset: reset || since === 0 });
  }
}

/** Owns every harness and every live session, and fans events out to subscribers. */
export class Hub implements HarnessEvents {
  private readonly harnesses = new Map<string, Harness>();
  private readonly sessions = new Map<string, Session>();
  private readonly listeners = new Set<Subscriber>();
  /** Which listeners are on screen, and which session each shows. */
  private readonly presence = new Map<Subscriber, { visible: boolean; sessionId: string | null }>();
  /** Called when something needs a person's attention (push notifications). */
  onAttention: (attention: Attention) => void = () => {};
  private readonly history: History;
  private readonly checkpoints: Checkpoints;
  /** Set once: the agents' browser tools and what they capture. */
  captures: Captures | null = null;
  /** A session was closed or deleted: its terminal, and (deleted) shares of its servers, go too. */
  onGone: (gone: { sessionId: string; cwd: string; deleted: boolean }) => void = () => {};
  /** Where the worktrees of sessions with their own branch go. */
  worktreesDir = "";
  /** The app settings: defaults for new sessions. */
  defaults: () => { sessionMode: SessionMode; autoReview: boolean } = () => ({ sessionMode: "inplace", autoReview: false });
  /** When agents may use the browser tools (from the settings). */
  browserTools: () => "ask" | "auto" | "off" = () => "ask";
  browserSites: () => "local" | "any" = () => "local";

  /** Folders no tool call is ever auto-approved in (the gateway's own config). */
  private readonly protectedDirs: string[];

  constructor(defs: HarnessDef[], history: History, checkpoints: Checkpoints, protectedDirs: string[] = []) {
    for (const def of defs) this.harnesses.set(def.id, new Harness(def, this));
    this.history = history;
    this.checkpoints = checkpoints;
    this.protectedDirs = protectedDirs.map((d) => realish(d));
    // Everything from earlier runs is history until reopened.
    for (const meta of history.list()) {
      // A review the gateway stopped in the middle of: nobody will read it.
      if (meta.reviewOf) {
        history.delete(meta.sessionId);
        continue;
      }
      this.sessions.set(meta.sessionId, new Session({ ...meta, approvals: meta.approvals ?? "ask" }, history, true));
    }
  }

  // ---- queries -------------------------------------------------------------

  harnessInfo(): HarnessInfo[] {
    return [...this.harnesses.values()].map((h) => ({ ...h.info(), liveSessions: this.liveSessionsOn(h.id) }));
  }

  /** The sign-in command of a harness, if it has one. */
  loginCommand(harnessId: string): string[] | null {
    return this.harnesses.get(harnessId)?.def.login ?? null;
  }

  /**
   * Restart a harness's process so it reads new keys or logins. Its open sessions close; they
   * can be reopened.
   */
  restartHarness(harnessId: string): void {
    this.harness(harnessId).stop();
  }

  /** Restart the harnesses that are running but have no open sessions: nothing is lost. */
  restartIdleHarnesses(): void {
    for (const h of this.harnesses.values()) {
      if (h.isRunning && this.liveSessionsOn(h.id) === 0) h.stop();
    }
  }

  private liveSessionsOn(harnessId: string): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.harnessId === harnessId && s.live) n++;
    return n;
  }

  /** Every session: live ones and history. */
  allSessions(): SessionSummary[] {
    return [...this.sessions.values()].map((s) => s.summary());
  }

  /** Saved sessions a harness knows about (ACP session/list), merged with what is live. */
  async savedSessions(harnessId: string, cwd?: string): Promise<SessionSummary[]> {
    const harness = this.harness(harnessId);
    const { init } = await harness.agent();
    if (!init.agentCapabilities?.sessionCapabilities?.list) return [];
    const result = await harness.request((agent) =>
      agent.request(methods.agent.session.list, cwd ? { cwd } : {}),
    );
    return result.sessions.map(
      (info) =>
        this.sessions.get(info.sessionId)?.summary() ?? {
          sessionId: info.sessionId,
          harnessId,
          cwd: info.cwd,
          title: info.title ?? null,
          updatedAt: info.updatedAt ?? null,
          live: false,
          running: false,
          pendingPermissions: 0,
          accepts: { images: false, files: true },
          approvals: "ask" as const,
        },
    );
  }

  // ---- session lifecycle -------------------------------------------------

  async createSession(
    harnessId: string,
    cwd: string,
    approvals: ApprovalPolicy = "ask",
    options: {
      mode?: SessionMode;
      includeChanges?: boolean;
      autoReview?: boolean;
      reviewOf?: string;
      /** Carry on in an existing worktree (continuing a session). */
      workspace?: SessionWorkspace | null;
    } = {},
  ): Promise<SessionSummary> {
    const harness = this.harness(harnessId);
    const captures = randomUUID();

    // Its own branch, in a worktree, when asked and the folder is in a git repository.
    let workspace = options.workspace ?? null;
    let runCwd = cwd;
    let made = false;
    if (!workspace && (options.mode ?? this.defaults().sessionMode) === "worktree" && !options.reviewOf) {
      const repo = await repoRoot(cwd);
      // A repository without commits has nothing to branch from: the session works in the folder.
      if (repo && (await git(repo, ["rev-parse", "--verify", "-q", "HEAD"])).code === 0) {
        const created = await createWorktree(this.worktreesDir, cwd, repo, options.includeChanges === true);
        workspace = created.workspace;
        runCwd = created.cwd;
        made = true;
      }
    }

    let response;
    try {
      response = await harness.request((agent) =>
        agent.request(methods.agent.session.new, { cwd: runCwd, mcpServers: options.reviewOf ? [] : this.mcpServers(captures) }),
      );
    } catch (error) {
      if (made && workspace) await removeWorktree(workspace, true).catch(() => {});
      throw error;
    }
    const session = new Session(
      {
        sessionId: response.sessionId,
        harnessId,
        cwd: runCwd,
        title: null,
        updatedAt: new Date().toISOString(),
        approvals: checkPolicy(approvals),
        captures,
        workspace,
        autoReview: options.autoReview ?? (options.reviewOf ? false : this.defaults().autoReview),
        reviewOf: options.reviewOf ?? null,
      },
      this.history,
    );
    if (made && workspace) {
      session.note =
        `[Context from MobiVibe: you're working in a git worktree, a separate copy of the project on its own branch ` +
        `(${workspace.branch}, from ${workspace.base}), so the user's folder and other sessions aren't affected. ` +
        `Files git ignores, like node_modules or build output, aren't here yet: install dependencies before running ` +
        `the project. You may commit as you go; the user merges the branch when they're done.]`;
    }
    session.save(true);
    session.promptCaps = (await harness.agent()).init.agentCapabilities?.promptCapabilities ?? {};
    session.configOptions = response.configOptions ?? [];
    session.modes = response.modes ?? null;
    session.pushConfig();
    this.sessions.set(session.sessionId, session);
    this.broadcastSessions();
    return session.summary();
  }

  /**
   * Reopen a session. For one from our history, the harness reloads its context and we keep our
   * own log; for one only the harness knows (started elsewhere), its replayed history becomes the log.
   */
  async openSession(harnessId: string, sessionId: string, cwd: string): Promise<SessionSummary> {
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 256) throw new Error("Not a session id");
    if (typeof cwd !== "string" || !cwd.startsWith("/")) throw new Error("cwd must be an absolute path");
    const existing = this.sessions.get(sessionId);
    if (existing && existing.harnessId !== harnessId) throw new Error(`That session belongs to ${existing.harnessId}, not ${harnessId}.`);
    if (existing?.live) return existing.summary();
    const harness = this.harness(harnessId);
    if (!(await harness.agent()).init.agentCapabilities?.loadSession) {
      throw new Error(`${harness.info().name} can't reopen sessions. Start a new one; this conversation stays in your history.`);
    }

    if (existing) {
      existing.load();
      existing.replaying = true;
      try {
        const response = await harness.request((agent) =>
          agent.request(methods.agent.session.load, {
            sessionId,
            cwd: existing.cwd,
            mcpServers: this.mcpServers(existing.captures),
          }),
        );
        existing.promptCaps = (await harness.agent()).init.agentCapabilities?.promptCapabilities ?? {};
        existing.configOptions = response?.configOptions ?? [];
        existing.modes = response?.modes ?? null;
        existing.live = true;
        existing.pushConfig();
      } finally {
        existing.replaying = false;
      }
      this.broadcastSessions();
      return existing.summary();
    }

    // Register first so the replayed history lands in this session's log.
    const session = new Session(
      { sessionId, harnessId, cwd, title: null, updatedAt: new Date().toISOString(), approvals: "ask" },
      this.history,
    );
    this.sessions.set(sessionId, session);
    try {
      const response = await harness.request((agent) =>
        agent.request(methods.agent.session.load, { sessionId, cwd, mcpServers: this.mcpServers(session.captures) }),
      );
      session.promptCaps = (await harness.agent()).init.agentCapabilities?.promptCapabilities ?? {};
      session.configOptions = response?.configOptions ?? [];
      session.modes = response?.modes ?? null;
      session.pushConfig();
    } catch (error) {
      this.sessions.delete(sessionId);
      this.history.delete(sessionId);
      throw error;
    }
    session.save(true);
    this.broadcastSessions();
    return session.summary();
  }

  /**
   * Carry on a conversation the harness can't reopen: a new session in the same folder, which
   * gets the earlier transcript with its first prompt.
   */
  async continueSession(sessionId: string): Promise<SessionSummary> {
    const old = this.session(sessionId);
    old.load();
    // A worktree session carries on in the same worktree, if it's still there.
    const workspace = old.workspace && !old.workspace.finished && existsSync(old.workspace.dir) ? old.workspace : null;
    const summary = await this.createSession(old.harnessId, old.cwd, old.approvals, {
      workspace,
      mode: workspace ? "worktree" : "inplace",
      autoReview: old.autoReview,
    });
    const next = this.session(summary.sessionId);
    next.title = old.title ? `${old.title.replace(/ \(continued\)$/, "")} (continued)` : null;
    next.titleSet = old.titleSet;
    next.notify = old.notify;
    next.instructions = old.instructions;
    next.note =
      "[Context from MobiVibe: this continues an earlier conversation in this folder, which you can't see. " +
      `Its transcript, most recent part:\n\n${old.transcript(30_000)}\n\n— end of the earlier conversation. The user's new message follows.]`;
    next.push({ kind: "continued", fromSessionId: old.sessionId, title: old.title });
    next.save(true);
    this.broadcastSessions();
    return next.summary();
  }

  /**
   * Close an open session: the agent lets it go (when it supports that) and it moves to history,
   * where it can be reopened. One where nothing was asked is simply removed.
   */
  async closeSession(sessionId: string): Promise<{ deleted: boolean }> {
    const session = this.session(sessionId);
    if (session.running) throw new Error("The agent is working in this session. Stop it first.");
    const harness = this.harness(session.harnessId);
    if (session.live && harness.isRunning) {
      const caps = (await harness.agent()).init.agentCapabilities?.sessionCapabilities as { close?: unknown } | undefined;
      if (caps?.close) {
        await harness
          .request((agent) => agent.request(methods.agent.session.close, { sessionId }))
          .catch((error) => console.error(`[${session.harnessId}] session/close: ${errorMessage(error)}`));
      }
    }
    if (session.empty) {
      this.deleteSession(sessionId);
      return { deleted: true };
    }
    for (const requestId of [...session.pending.keys()]) this.resolvePermission(sessionId, requestId, null);
    session.live = false;
    session.save(true);
    this.onGone({ sessionId, cwd: session.cwd, deleted: false });
    this.broadcastSessions();
    return { deleted: false };
  }

  /** Forget a session and its history. The harness may still have its own copy. */
  deleteSession(sessionId: string): void {
    const session = this.session(sessionId);
    if (session.running) throw new Error("The agent is working in this session. Stop it first.");
    for (const requestId of [...session.pending.keys()]) this.resolvePermission(sessionId, requestId, null);
    this.sessions.delete(sessionId);
    this.history.delete(sessionId);
    this.captures?.remove(session.captures);
    // Its folder's snapshots go with the last session that used the folder.
    if (![...this.sessions.values()].some((s) => s.cwd === session.cwd)) {
      void this.checkpoints.forget(session.cwd).catch((error) => console.error(`checkpoints of ${session.cwd}: ${errorMessage(error)}`));
    }
    this.onGone({ sessionId, cwd: session.cwd, deleted: true });
    // Its worktree goes, its work stays on its branch (committed); an empty branch goes too.
    // Unless another session carries on in the same worktree.
    const ws = session.workspace;
    if (ws && !ws.finished && ![...this.sessions.values()].some((s) => s.workspace?.dir === ws.dir)) {
      void shelveWorktree(ws).catch((error) => console.error(`worktree ${ws.dir}: ${errorMessage(error)}`));
    }
    this.broadcastSessions();
  }

  // ---- versions: finishing, pull requests, reviews ---------------------------

  /** Move worktrees of unfinished sessions from `oldRoot` to the worktrees folder (git worktree move). */
  async moveWorktrees(oldRoot: string): Promise<void> {
    if (!existsSync(oldRoot)) return;
    for (const session of this.sessions.values()) {
      const ws = session.workspace;
      if (!ws || ws.finished || !ws.dir.startsWith(oldRoot + sep) || !existsSync(ws.dir)) continue;
      const dir = join(this.worktreesDir, relative(oldRoot, ws.dir));
      mkdirSync(dirname(dir), { recursive: true });
      const moved = await git(ws.repo, ["worktree", "move", ws.dir, dir]);
      if (moved.code !== 0) {
        console.error(`couldn't move worktree ${ws.dir}: ${moved.stderr.trim()}`);
        continue;
      }
      session.cwd = join(dir, relative(ws.dir, session.cwd));
      session.workspace = { ...ws, dir };
      session.save(true);
    }
    this.broadcastSessions();
  }

  /** The folder git commands for this session run in: its worktree, or its repository. */
  async gitRoot(sessionId: string): Promise<{ root: string; workspace: SessionWorkspace | null }> {
    const session = this.session(sessionId);
    const ws = session.workspace && !session.workspace.finished ? session.workspace : null;
    if (ws) return { root: ws.dir, workspace: ws };
    const root = await repoRoot(session.cwd);
    if (!root) throw new Error("This session's folder isn't in a git repository.");
    return { root, workspace: null };
  }

  /** Merge, squash, keep or discard a worktree session's branch; the session closes. */
  async finishSession(sessionId: string, action: FinishAction, message: string): Promise<SessionSummary> {
    const session = this.session(sessionId);
    const ws = session.workspace;
    if (!ws || ws.finished) throw new Error("This session doesn't have a branch of its own to finish.");
    if (session.running) throw new Error("The agent is working. Stop it or wait for it to finish first.");
    if (!["merge", "squash", "keep", "discard"].includes(action)) throw new Error("Not a way to finish");
    const result = await finish(ws, action, message.trim() || session.title || "Changes from a MobiVibe session");
    session.workspace = { ...ws, finished: { action, at: new Date().toISOString(), ...result } };
    if (session.live) {
      for (const requestId of [...session.pending.keys()]) this.resolvePermission(sessionId, requestId, null);
      const harness = this.harness(session.harnessId);
      if (harness.isRunning) {
        const caps = (await harness.agent()).init.agentCapabilities?.sessionCapabilities as { close?: unknown } | undefined;
        if (caps?.close) await harness.request((agent) => agent.request(methods.agent.session.close, { sessionId })).catch(() => {});
      }
      session.live = false;
    }
    session.save(true);
    this.onGone({ sessionId, cwd: session.cwd, deleted: false });
    this.broadcastSessions();
    return session.summary();
  }

  async openPullRequest(sessionId: string, title: string, body: string): Promise<{ url: string | null; created: boolean }> {
    const session = this.session(sessionId);
    const ws = session.workspace;
    if (!ws || ws.finished) throw new Error("Pull requests are for sessions with a branch of their own.");
    if (session.running) throw new Error("The agent is working. Stop it or wait for it to finish first.");
    const pr = await openPullRequest(ws, title.trim() || session.title || ws.branch, body);
    session.workspace = { ...ws, pr: { url: pr.url, number: pr.number } };
    session.save(true);
    this.broadcastSessions();
    return { url: pr.url, created: pr.created };
  }

  /** Rename a session, choose what it notifies about, or give the agent standing instructions. */
  updateSession(sessionId: string, change: SessionChange): SessionSummary {
    const session = this.session(sessionId);
    if (change.title !== undefined) {
      const title = String(change.title).replace(/\s+/g, " ").trim().slice(0, 120);
      session.titleSet = Boolean(title);
      // Cleared: the first prompt's title, until the agent names it.
      if (title) session.title = title;
      else session.title = titleFrom(session.firstPrompt() ?? "");
    }
    if (change.notify !== undefined) {
      if (!["all", "needs", "off"].includes(change.notify)) throw new Error("Notifications are all, needs or off.");
      session.notify = change.notify;
    }
    if (change.instructions !== undefined) {
      const text = String(change.instructions).trim();
      if (text.length > 4000) throw new Error("Keep the instructions under 4000 characters.");
      session.instructions = text || null;
    }
    session.save(true);
    this.broadcastSessions();
    return session.summary();
  }

  setAutoReview(sessionId: string, on: boolean): void {
    const session = this.session(sessionId);
    session.autoReview = on;
    session.save(true);
    this.broadcastSessions();
  }

  /**
   * Have an agent review the session's changes: a short-lived session of the same harness gets the
   * diff and reports findings, which land in this session's chat. It may not change anything.
   */
  async startReview(sessionId: string): Promise<void> {
    const session = this.session(sessionId);
    if (session.reviewOf) throw new Error("This is a review.");
    if (session.reviewing) throw new Error("A review is already running.");
    const { root, workspace } = await this.gitRoot(sessionId);
    const changes = await review(root, workspace);
    if (!changes.files.length) throw new Error("There are no changes to review.");
    session.reviewing = true;
    const id = randomUUID();
    session.push({ kind: "review", id, status: "running", at: Date.now() });
    void this.runReview(session, id, changes).finally(() => (session.reviewing = false));
  }

  private async runReview(session: Session, id: string, changes: Review): Promise<void> {
    let reviewer: string | null = null;
    try {
      let diff = "";
      for (const f of changes.files) {
        if (f.binary) continue;
        if (diff.length + f.diff.length > 150_000) {
          diff += `\n(${f.path} and later files left out: too long)\n`;
          break;
        }
        diff += f.diff + "\n";
      }
      const created = await this.createSession(session.harnessId, session.cwd, "ask", { mode: "inplace", reviewOf: session.sessionId });
      reviewer = created.sessionId;
      const r = this.session(reviewer);
      r.title = `Review of ${session.title || shortPath(session.place)}`;
      await this.prompt(reviewer, REVIEW_PROMPT + `\n\nThe changes, against ${changes.against}:\n\n${diff}`);
      const answer = r.lastAgentText();
      const findings: ReviewFinding[] = [];
      let summary = "";
      for (const line of answer.split("\n")) {
        const f = /^\s*FINDING\s+(bug|risk|question|nit)\s+(.+?)(?::(\d+))?:\s+(.+)$/i.exec(line);
        if (f) findings.push({ severity: f[1]!.toLowerCase() as ReviewFinding["severity"], path: f[2]!.trim(), line: f[3] ? Number(f[3]) : null, text: f[4]!.trim() });
        const s = /^\s*SUMMARY:\s*(.+)$/i.exec(line);
        if (s) summary = s[1]!.trim();
      }
      if (!findings.length && !summary) summary = answer.trim().slice(0, 2000) || "The reviewer didn't answer.";
      session.push({ kind: "review", id, status: "done", findings, summary, reviewer: this.harness(session.harnessId).info().name, at: Date.now() });
    } catch (error) {
      session.push({ kind: "review", id, status: "failed", error: errorMessage(error), at: Date.now() });
    } finally {
      if (reviewer) {
        await this.closeSession(reviewer).catch(() => {});
        try {
          this.deleteSession(reviewer);
        } catch {
          // already gone
        }
      }
    }
  }

  async prompt(sessionId: string, text: string, attachments: Attachment[] = []): Promise<void> {
    const session = this.session(sessionId);
    if (!session.live) throw new Error("This session is closed. Reopen it first.");
    if (session.running) throw new Error("The agent is still working. Stop it or wait for it to finish.");
    const harness = this.harness(session.harnessId);
    const note = session.note;
    // Standing instructions go with every prompt, so they survive the agent compacting its context.
    // (Starting with "[Context from MobiVibe" keeps agents' titles made from it out, as with notes.)
    const instructions = session.instructions
      ? `[Context from MobiVibe: the user's standing instructions for this session. Follow them in every turn:\n${session.instructions}\n— end of instructions.]`
      : null;
    const prompt = buildPrompt([instructions, note, text].filter(Boolean).join("\n\n"), attachments, session.promptCaps);

    session.running = true;
    if (!session.title && !session.hasPrompts()) session.title = titleFrom(text);
    session.push({ kind: "prompt", text, attachments: attachments.map((a) => a.name), at: Date.now() });
    this.broadcastSessions();
    session.turnStart = Date.now();
    session.turnPaths.clear();
    const before = await this.snapshot(session);
    session.note = null;
    try {
      const response = await harness.request((agent) =>
        agent.request(methods.agent.session.prompt, { sessionId, prompt }),
      );
      session.push({ kind: "turn_end", stopReason: response.stopReason, at: Date.now(), ...turnUsage(response) });
      if (response.stopReason !== "cancelled") {
        this.attention({
          sessionId,
          kind: "done",
          title: `${session.title || shortPath(session.place)} is done`,
          body: lastAgentText(session) || "The agent finished its turn.",
        });
      }
    } catch (error) {
      session.push({ kind: "error", message: errorMessage(error), at: Date.now() });
      this.attention({ sessionId, kind: "error", title: `${session.title || shortPath(session.place)} failed`, body: errorMessage(error) });
    } finally {
      if (before) await this.recordTurn(session, before);
      session.running = false;
      this.broadcastSessions();
    }
  }

  /** Snapshot a session's folder; null when it can't be checkpointed. */
  private async snapshot(session: Session): Promise<string | null> {
    if (!this.checkpoints.supported(session.cwd)) return null;
    try {
      return await this.checkpoints.snapshot(session.cwd);
    } catch (error) {
      console.error(`checkpoint of ${session.cwd}: ${errorMessage(error)}`);
      return null;
    }
  }

  /** After a turn: log which files it changed, with checkpoints to view or undo them. */
  private async recordTurn(session: Session, before: string): Promise<void> {
    const after = await this.snapshot(session);
    if (!after) return;
    try {
      const files = await this.checkpoints.changes(session.cwd, before, after);
      if (files.length) {
        const root = realish(session.cwd);
        const touched = [...session.turnPaths]
          .map((p) => relative(root, realish(resolve(session.cwd, p))))
          .filter((p) => p && !p.startsWith("..") && !isAbsolute(p));
        const shared = this.othersIn(session, session.turnStart);
        session.push({
          kind: "checkpoint",
          before,
          after,
          files,
          at: Date.now(),
          started: session.turnStart,
          touched,
          ...(shared.length ? { shared } : {}),
        });
        // Auto review: after every turn that changed files, unless one is running.
        if (session.autoReview && !session.reviewOf && !session.reviewing) {
          void this.startReview(session.sessionId).catch((error) => console.error(`auto review: ${errorMessage(error)}`));
        }
      }
    } catch (error) {
      console.error(`checkpoint of ${session.cwd}: ${errorMessage(error)}`);
    }
  }

  /** Titles of other sessions sharing this session's folder that changed files since `at` (or are working now). */
  private othersIn(session: Session, at: number): string[] {
    const mine = realish(session.cwd);
    const overlaps = (other: string) => other === mine || other.startsWith(mine + sep) || mine.startsWith(other + sep);
    const names: string[] = [];
    for (const other of this.sessions.values()) {
      if (other === session || other.reviewOf || !overlaps(realish(other.cwd))) continue;
      // A turn of theirs that ended after `at` overlaps, wherever it started.
      if (other.running || other.turnsSince(0).some((e) => e.kind === "checkpoint" && e.at >= at)) {
        names.push(other.title || shortPath(other.place));
      }
    }
    return names;
  }

  /** Put the session folder back as it was at checkpoint `to`. */
  async rewind(sessionId: string, to: string): Promise<void> {
    const session = this.session(sessionId);
    if (session.running) throw new Error("Wait for the agent to finish, or stop it, before rewinding.");
    // Other sessions that changed this folder since then: only put back files this session's
    // own turns named, and leave the rest (theirs, maybe) alone.
    const origin = session.eventFor(to);
    const since = origin ? (origin.kind === "checkpoint" ? (origin.started ?? origin.at) : origin.at) : 0;
    let only: Set<string> | undefined;
    if (origin && this.othersIn(session, since).length) {
      only = new Set(
        origin.kind === "rewind"
          ? origin.files.map((f) => f.path)
          : session.turnsSince(since).flatMap((e) => (e.kind === "checkpoint" ? (e.touched ?? []) : e.files.map((f) => f.path))),
      );
      if (!only.size) {
        throw new Error(
          "Another session changed files in this folder since then, and this turn's tools didn't say which files they " +
            "changed, so MobiVibe can't tell its changes from the other session's. Undo them in the Git tab instead.",
        );
      }
    }
    const { from, files, skipped } = await this.checkpoints.restore(session.cwd, to, only);
    session.push({ kind: "rewind", to, from, files, at: Date.now(), ...(skipped.length ? { skipped } : {}) });
    if (files.length) {
      const list = files.slice(0, 20).map((f) => f.path).join(", ") + (files.length > 20 ? `, and ${files.length - 20} more` : "");
      session.note =
        `[Note from MobiVibe: the user rewound files in this folder to an earlier checkpoint (${list}). ` +
        `Files may differ from what you last saw: read them again before editing.]`;
    }
  }

  /** The diff of one file between two checkpoints of a session. */
  checkpointDiff(sessionId: string, from: string, to: string, path: string): Promise<string> {
    return this.checkpoints.diff(this.session(sessionId).cwd, from, to, path);
  }

  setApprovals(sessionId: string, policy: ApprovalPolicy): void {
    const session = this.session(sessionId);
    session.approvals = checkPolicy(policy);
    session.save(true);
    this.broadcastSessions();
  }

  async cancel(sessionId: string): Promise<void> {
    const session = this.session(sessionId);
    // ACP: on cancel, the client answers every open permission request with "cancelled".
    for (const requestId of [...session.pending.keys()]) this.resolvePermission(sessionId, requestId, null);
    if (!session.running) return;
    const { agent } = await this.harness(session.harnessId).agent();
    await agent.notify(methods.agent.session.cancel, { sessionId });
  }

  async setConfig(sessionId: string, configId: string, value: string | boolean): Promise<void> {
    const session = this.session(sessionId);
    const response = await this.harness(session.harnessId).request((agent) =>
      agent.request(
        methods.agent.session.setConfigOption,
        typeof value === "boolean"
          ? { sessionId, configId, type: "boolean", value }
          : { sessionId, configId, value },
      ),
    );
    session.configOptions = response.configOptions;
    session.pushConfig();
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    const session = this.session(sessionId);
    await this.harness(session.harnessId).request((agent) =>
      agent.request(methods.agent.session.setMode, { sessionId, modeId }),
    );
    if (session.modes) session.modes = { ...session.modes, currentModeId: modeId };
    session.pushConfig();
  }

  setPresence(sub: Subscriber, visible: boolean, sessionId: string | null): void {
    this.presence.set(sub, { visible, sessionId });
  }

  /** The folder of a session the gateway knows about. */
  cwdOf(sessionId: string): string {
    return this.session(sessionId).cwd;
  }

  resolvePermission(sessionId: string, requestId: string, optionId: string | null): void {
    const session = this.session(sessionId);
    const pending = session.pending.get(requestId);
    if (!pending) return; // already answered, possibly from another device
    if (optionId !== null && !pending.options.includes(optionId)) throw new Error("Not one of the options offered");
    session.pending.delete(requestId);
    pending.resolve({
      outcome: optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId },
    });
    session.push({ kind: "permission_resolved", requestId, optionId });
    this.broadcastSessions();
  }

  // ---- subscriptions -------------------------------------------------------

  addListener(sub: Subscriber): void {
    this.listeners.add(sub);
    sub.send({ type: "sessions", sessions: this.allSessions() });
  }

  removeListener(sub: Subscriber): void {
    this.listeners.delete(sub);
    this.presence.delete(sub);
    for (const session of this.sessions.values()) session.subscribers.delete(sub);
  }

  subscribe(sub: Subscriber, sessionId: string, since: number): void {
    // Unknown ids: a session deleted from another device. Nothing to show.
    if (!this.sessions.has(sessionId)) return sub.send({ type: "events", sessionId, events: [], reset: true });
    const session = this.session(sessionId);
    session.subscribers.add(sub);
    session.replay(sub, since);
  }

  unsubscribe(sub: Subscriber, sessionId: string): void {
    this.sessions.get(sessionId)?.subscribers.delete(sub);
  }

  shutdown(): void {
    for (const session of this.sessions.values()) session.flush();
    this.history.flush([...this.sessions.values()].map((s) => s.meta()));
    for (const harness of this.harnesses.values()) harness.stop();
  }

  // ---- HarnessEvents ---------------------------------------------------------

  onUpdate(harnessId: string, { sessionId, update }: SessionNotification): void {
    const session = this.sessions.get(sessionId);
    if (!session) return; // e.g. a subagent's child session we never opened
    if (session.harnessId !== harnessId) return; // another harness's session with the same id
    if (session.replaying) return; // reopening: our log already has this
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      if (update.kind) session.toolKinds.set(update.toolCallId, update.kind);
      if (update.rawInput !== undefined) session.toolInputs.set(update.toolCallId, update.rawInput);
      const paths = [
        ...(update.locations ?? []).map((l) => l.path),
        ...(update.content ?? []).flatMap((c) => (c.type === "diff" ? [c.path] : [])),
      ];
      if (session.running) for (const p of paths) session.turnPaths.add(p);
      if (paths.length) session.toolLocations.set(update.toolCallId, [...new Set([...(session.toolLocations.get(update.toolCallId) ?? []), ...paths])]);
    }
    // While our own prompt runs, the gateway already logged it as a "prompt"
    // event; an agent's echo of it would show the message twice.
    if (update.sessionUpdate === "user_message_chunk" && session.running) return;
    // (A title made from our own context note says nothing about the session.)
    if (update.sessionUpdate === "session_info_update" && update.title && !session.titleSet && !update.title.startsWith("[Context from MobiVibe")) {
      session.title = update.title;
      this.broadcastSessions();
    }
    if (update.sessionUpdate === "config_option_update") {
      session.configOptions = update.configOptions;
      return session.pushConfig();
    }
    if (update.sessionUpdate === "current_mode_update") {
      if (session.modes) session.modes = { ...session.modes, currentModeId: update.currentModeId };
      return session.pushConfig();
    }
    session.push({ kind: "update", update });
  }

  onPermission(
    harnessId: string,
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const session = this.sessions.get(request.sessionId);
    if (!session || session.harnessId !== harnessId) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    const requestId = randomUUID();

    // The session's approval policy may answer by itself. Allow once, so the harness's own
    // remembered permissions don't change behind the user's back.
    // A reviewer only reads the diff it was given: it may not run or change anything.
    if (session.reviewOf) {
      const reject = request.options.find((o) => o.kind === "reject_once") ?? request.options.find((o) => o.kind === "reject_always");
      return Promise.resolve(reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } });
    }
    // Only ever "allow once": "always" would make the harness remember it, for this session and
    // possibly others it runs, without MobiVibe seeing it. Without a once option, ask.
    const allow = this.autoApproves(session, request) ? request.options.find((o) => o.kind === "allow_once") : undefined;
    if (allow) {
      session.push({ kind: "permission", requestId, toolCall: request.toolCall, options: request.options });
      session.push({ kind: "permission_resolved", requestId, optionId: allow.optionId, auto: true });
      return Promise.resolve({ outcome: { outcome: "selected", optionId: allow.optionId } });
    }

    return new Promise((resolve) => {
      session.pending.set(requestId, { resolve, options: request.options.map((o) => o.optionId) });
      // The agent withdrew the request (for example, its turn was cancelled).
      signal.addEventListener("abort", () => this.resolvePermission(session.sessionId, requestId, null), {
        once: true,
      });
      session.push({ kind: "permission", requestId, toolCall: request.toolCall, options: request.options });
      this.broadcastSessions();
      this.attention({
        sessionId: session.sessionId,
        kind: "permission",
        title: `${session.title || shortPath(session.place)} needs permission`,
        body: request.toolCall.title ?? "The agent wants to run a tool.",
      });
    });
  }

  onExit(harnessId: string, reason: string): void {
    for (const session of this.sessions.values()) {
      if (session.harnessId !== harnessId || !session.live) continue;
      for (const pending of session.pending.values()) pending.resolve({ outcome: { outcome: "cancelled" } });
      session.pending.clear();
      session.live = false;
      session.running = false;
      session.push({ kind: "error", message: `The ${harnessId} process ${reason}. Reopen the session to continue.`, at: Date.now() });
    }
    this.broadcastSessions();
  }

  /** A capture appeared in a captures folder: show it in that session's chat. */
  onCapture(key: string, capture: Capture): void {
    for (const session of this.sessions.values()) {
      if (session.captures !== key) continue;
      session.load();
      if (session.hasCapture(capture.id)) return;
      session.push({ kind: "capture", capture });
      return;
    }
  }

  /** The captures folder of a session, for serving its files. */
  capturesKey(sessionId: string): string {
    return this.session(sessionId).captures;
  }

  // ---- helpers -------------------------------------------------------------

  private mcpServers(captures: string) {
    const servers = this.captures?.mcpServers(captures, this.browserTools(), this.browserSites()) ?? [];
    return servers;
  }

  /** Whether the session's approval policy answers this request without asking. */
  private autoApproves(session: Session, request: RequestPermissionRequest): boolean {
    if (session.approvals === "all") return true;
    if (session.approvals === "ask") return false;
    const id = request.toolCall.toolCallId;
    const kind = request.toolCall.kind ?? session.toolKinds.get(id);
    if (!kind || !EDIT_KINDS.has(kind)) return false;
    // A session in / or the home folder (or above it) reaches shell startup files, ~/.local/bin and
    // the like: there, "edits" means asking.
    const root = realish(session.cwd);
    const home = realish(homedir());
    if (root === sep || home === root || home.startsWith(root + sep)) return false;
    const reported = [
      ...(request.toolCall.locations ?? []).map((l) => l.path),
      ...(session.toolLocations.get(id) ?? []),
    ];
    // Also every path in the tool's own input: an agent may report fewer than it touches.
    const input = [...pathsIn(request.toolCall.rawInput), ...pathsIn(session.toolInputs.get(id))];
    const paths = [...new Set([...reported, ...input])];
    // A move names two paths; with fewer, the other isn't known.
    if (kind === "move" && paths.length < 2) return false;
    // Without knowing which files it touches, it can't be checked: ask.
    return paths.length > 0 && paths.every((path) => this.safeToAutoApprove(session.cwd, path));
  }

  /** Inside the session folder (following symlinks), not in a protected folder, not a sensitive file. */
  private safeToAutoApprove(cwd: string, path: string): boolean {
    const root = realish(cwd);
    const full = realish(resolve(cwd, path));
    const rel = relative(root, full);
    if (rel.startsWith("..") || isAbsolute(rel)) return false;
    if (this.protectedDirs.some((dir) => full === dir || full.startsWith(dir + sep))) return false;
    const parts = rel.split(sep);
    return !parts.some((part) => SENSITIVE_PARTS.has(part)) && !sensitiveName(parts.at(-1) ?? "");
  }

  private harness(id: string): Harness {
    const harness = this.harnesses.get(id);
    if (!harness) throw new Error(`Unknown harness: ${id}`);
    return harness;
  }

  private session(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Unknown session: ${id}`);
    return session;
  }

  /** Tell the person, unless a client has this session on screen right now. */
  private attention(attention: Attention): void {
    // Reviews report in their session's chat, not as notifications.
    const session = this.sessions.get(attention.sessionId);
    if (session?.reviewOf) return;
    if (session?.notify === "off" || (session?.notify === "needs" && attention.kind === "done")) return;
    for (const p of this.presence.values()) if (p.visible && p.sessionId === attention.sessionId) return;
    this.onAttention(attention);
  }

  private broadcastSessions(): void {
    const message: ServerMessage = { type: "sessions", sessions: this.allSessions() };
    for (const sub of this.listeners) sub.send(message);
  }
}

/** Turn a prompt and its attachments into ACP content blocks the harness accepts. */
function buildPrompt(text: string, attachments: Attachment[], caps: PromptCapabilities): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  const inlined: string[] = [];
  for (const file of attachments) {
    if (file.mimeType.startsWith("image/")) {
      if (!caps.image) throw new Error(`This harness can't take images (${file.name}).`);
      blocks.push({ type: "image", mimeType: file.mimeType, data: file.data });
      continue;
    }
    const content = Buffer.from(file.data, "base64");
    if (content.subarray(0, 8000).includes(0)) throw new Error(`${file.name} looks binary; only text files and images can be attached.`);
    const uri = `attachment:///${encodeURIComponent(file.name)}`;
    if (caps.embeddedContext) {
      blocks.push({ type: "resource", resource: { uri, mimeType: file.mimeType || "text/plain", text: content.toString("utf8") } });
    } else {
      // Harnesses without embedded files get them as plain text in the prompt.
      const name = file.name.replace(/[<>&"\n\r]/g, (c) => `&#${c.charCodeAt(0)};`);
      inlined.push(`<file name="${name}">\n${content.toString("utf8")}\n</file>`);
    }
  }
  return [{ type: "text", text: inlined.length ? `${text}\n\n${inlined.join("\n\n")}` : text }, ...blocks];
}

/** A path with symlinks resolved, for as much of it as exists (the file itself may be new). */
function realish(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      return join(realpathSync(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.push(basename(current));
      current = parent;
    }
  }
}

function checkPolicy(policy: unknown): ApprovalPolicy {
  if (!APPROVAL_POLICIES.includes(policy as ApprovalPolicy)) throw new Error(`Unknown approval policy: ${String(policy)}`);
  return policy as ApprovalPolicy;
}

/** A first prompt, shortened to a session title. */
function titleFrom(text: string): string | null {
  const line = text.trim().split("\n")[0]!.trim();
  if (!line) return null;
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line;
}

function shortPath(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

/** The end of the agent's last message, for a notification body. */
function lastAgentText(session: Session): string {
  return session.lastAgentText().replace(/\s+/g, " ").trim().slice(-160);
}

export function errorMessage(error: unknown): string {
  // JSON-RPC errors often say "Internal error" and put the real reason in `data`.
  const data = (error as { data?: unknown } | null)?.data;
  const detail =
    typeof data === "string" ? data
    : data && typeof data === "object" && "details" in data ? String(data.details)
    : data && typeof data === "object" && "message" in data ? String(data.message)
    : null;
  if (error instanceof Error) return detail && detail !== error.message ? `${error.message}: ${detail}` : error.message;
  if (error && typeof error === "object" && "message" in error) return String(error.message);
  return String(error);
}

/** The tokens a prompt response reports (an unstable ACP field some harnesses send). */
function turnUsage(response: unknown): { usage?: TurnUsage } {
  const u = (response as { usage?: Record<string, unknown> } | null)?.usage;
  if (!u || typeof u.totalTokens !== "number") return {};
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  return {
    usage: {
      inputTokens: n(u.inputTokens) ?? 0,
      outputTokens: n(u.outputTokens) ?? 0,
      totalTokens: u.totalTokens,
      ...(n(u.cachedReadTokens) ? { cachedReadTokens: n(u.cachedReadTokens) } : {}),
      ...(n(u.cachedWriteTokens) ? { cachedWriteTokens: n(u.cachedWriteTokens) } : {}),
    },
  };
}

const REVIEW_PROMPT =
  "Review the code changes below, which another agent made. Don't change files or run anything: everything you need " +
  "is here. Report real problems only: bugs, missed cases, security holes, things that will break or confuse. Not style.\n" +
  "Answer with one finding per line, exactly like this:\n" +
  "FINDING <bug|risk|question|nit> <path>:<line>: <what's wrong and why>\n" +
  "where <line> is the line in the new version of the file (count from the @@ headers). End with one line:\n" +
  "SUMMARY: <one sentence on the change as a whole>\n" +
  "If nothing is worth flagging, answer only the SUMMARY line.";

/** Keys in a tool's input that usually hold file paths. */
const PATH_KEYS = /^(path|paths|file|files|file_?path|filename|target|source|src|dest|destination|from|to|old_?path|new_?path|dir|directory|cwd)$/i;

/** The file paths a tool's raw input names (strings under path-like keys, at any depth). */
function pathsIn(input: unknown, depth = 0): string[] {
  if (!input || typeof input !== "object" || depth > 4) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (PATH_KEYS.test(key)) {
      if (typeof value === "string" && value) out.push(value);
      else if (Array.isArray(value)) out.push(...value.filter((v): v is string => typeof v === "string" && !!v));
    } else if (typeof value === "object") out.push(...pathsIn(value, depth + 1));
  }
  return out;
}
