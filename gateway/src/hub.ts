import { randomUUID } from "node:crypto";
import {
  methods,
  type ContentBlock,
  type PromptCapabilities,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionModeState,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import type { HarnessDef } from "./config.ts";
import { Harness, type HarnessEvents } from "./harness.ts";
import type {
  Attachment,
  GatewayEvent,
  HarnessInfo,
  SeqEvent,
  ServerMessage,
  SessionSummary,
} from "../../shared/protocol.ts";

/** Most events a session keeps in memory. Clients that fall further behind get a reset. */
const MAX_EVENTS = 50_000;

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
}

class Session {
  readonly sessionId: string;
  readonly harnessId: string;
  readonly cwd: string;
  title: string | null = null;
  updatedAt: string | null = null;
  live = true;
  running = false;
  configOptions: SessionConfigOption[] = [];
  modes: SessionModeState | null = null;
  promptCaps: PromptCapabilities = {};
  readonly pending = new Map<string, PendingPermission>();
  readonly subscribers = new Set<Subscriber>();
  private events: SeqEvent[] = [];
  private seq = 0;
  private outbox: SeqEvent[] = [];
  private flushScheduled = false;

  constructor(sessionId: string, harnessId: string, cwd: string) {
    this.sessionId = sessionId;
    this.harnessId = harnessId;
    this.cwd = cwd;
  }

  summary(): SessionSummary {
    return {
      sessionId: this.sessionId,
      harnessId: this.harnessId,
      cwd: this.cwd,
      title: this.title,
      updatedAt: this.updatedAt,
      live: this.live,
      running: this.running,
      pendingPermissions: this.pending.size,
      accepts: { images: Boolean(this.promptCaps.image), files: true },
    };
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

  pushConfig(): void {
    this.push({ kind: "config", configOptions: this.configOptions, modes: this.modes });
  }

  push(event: GatewayEvent): void {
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

  private flush(): void {
    this.flushScheduled = false;
    const events = this.outbox;
    this.outbox = [];
    if (events.length === 0) return;
    for (const sub of this.subscribers) sub.send({ type: "events", sessionId: this.sessionId, events });
  }

  /** Send everything after `since` to one subscriber, or a reset if it fell too far behind. */
  replay(sub: Subscriber, since: number): void {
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

  constructor(defs: HarnessDef[]) {
    for (const def of defs) this.harnesses.set(def.id, new Harness(def, this));
  }

  // ---- queries -------------------------------------------------------------

  harnessInfo(): HarnessInfo[] {
    return [...this.harnesses.values()].map((h) => h.info());
  }

  liveSessions(): SessionSummary[] {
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
        },
    );
  }

  // ---- session lifecycle -------------------------------------------------

  async createSession(harnessId: string, cwd: string): Promise<SessionSummary> {
    const harness = this.harness(harnessId);
    const response = await harness.request((agent) =>
      agent.request(methods.agent.session.new, { cwd, mcpServers: [] }),
    );
    const session = new Session(response.sessionId, harnessId, cwd);
    session.promptCaps = (await harness.agent()).init.agentCapabilities?.promptCapabilities ?? {};
    session.configOptions = response.configOptions ?? [];
    session.modes = response.modes ?? null;
    session.pushConfig();
    this.sessions.set(session.sessionId, session);
    this.broadcastSessions();
    return session.summary();
  }

  /** Reopen a saved session. The harness replays its history as session/update events. */
  async openSession(harnessId: string, sessionId: string, cwd: string): Promise<SessionSummary> {
    const existing = this.sessions.get(sessionId);
    if (existing?.live) return existing.summary();

    const harness = this.harness(harnessId);
    // Register first so the replayed history lands in this session's log.
    const session = new Session(sessionId, harnessId, cwd);
    if (existing) session.title = existing.title;
    this.sessions.set(sessionId, session);
    try {
      const response = await harness.request((agent) =>
        agent.request(methods.agent.session.load, { sessionId, cwd, mcpServers: [] }),
      );
      session.promptCaps = (await harness.agent()).init.agentCapabilities?.promptCapabilities ?? {};
      session.configOptions = response?.configOptions ?? [];
      session.modes = response?.modes ?? null;
      session.pushConfig();
    } catch (error) {
      if (existing) this.sessions.set(sessionId, existing);
      else this.sessions.delete(sessionId);
      throw error;
    }
    // Clients watching the old, dead session start over from the reloaded history.
    for (const sub of existing?.subscribers ?? []) {
      session.subscribers.add(sub);
      session.replay(sub, 0);
    }
    this.broadcastSessions();
    return session.summary();
  }

  async prompt(sessionId: string, text: string, attachments: Attachment[] = []): Promise<void> {
    const session = this.session(sessionId);
    if (!session.live) throw new Error("This session is closed. Reopen it first.");
    if (session.running) throw new Error("The agent is still working. Stop it or wait for it to finish.");
    const harness = this.harness(session.harnessId);
    const prompt = buildPrompt(text, attachments, session.promptCaps);

    session.running = true;
    session.push({ kind: "prompt", text, attachments: attachments.map((a) => a.name), at: Date.now() });
    this.broadcastSessions();
    try {
      const response = await harness.request((agent) =>
        agent.request(methods.agent.session.prompt, { sessionId, prompt }),
      );
      session.push({ kind: "turn_end", stopReason: response.stopReason, at: Date.now() });
      if (response.stopReason !== "cancelled") {
        this.attention({
          sessionId,
          kind: "done",
          title: `${session.title || shortPath(session.cwd)} is done`,
          body: lastAgentText(session) || "The agent finished its turn.",
        });
      }
    } catch (error) {
      session.push({ kind: "error", message: errorMessage(error), at: Date.now() });
      this.attention({ sessionId, kind: "error", title: `${session.title || shortPath(session.cwd)} failed`, body: errorMessage(error) });
    } finally {
      session.running = false;
      this.broadcastSessions();
    }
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
    sub.send({ type: "sessions", sessions: this.liveSessions() });
  }

  removeListener(sub: Subscriber): void {
    this.listeners.delete(sub);
    this.presence.delete(sub);
    for (const session of this.sessions.values()) session.subscribers.delete(sub);
  }

  subscribe(sub: Subscriber, sessionId: string, since: number): void {
    const session = this.session(sessionId);
    session.subscribers.add(sub);
    session.replay(sub, since);
  }

  unsubscribe(sub: Subscriber, sessionId: string): void {
    this.sessions.get(sessionId)?.subscribers.delete(sub);
  }

  shutdown(): void {
    for (const harness of this.harnesses.values()) harness.stop();
  }

  // ---- HarnessEvents ---------------------------------------------------------

  onUpdate(_harnessId: string, { sessionId, update }: SessionNotification): void {
    const session = this.sessions.get(sessionId);
    if (!session) return; // e.g. a subagent's child session we never opened
    // While our own prompt runs, the gateway already logged it as a "prompt"
    // event; an agent's echo of it would show the message twice.
    if (update.sessionUpdate === "user_message_chunk" && session.running) return;
    if (update.sessionUpdate === "session_info_update" && update.title !== undefined) {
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
    _harnessId: string,
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const session = this.sessions.get(request.sessionId);
    if (!session) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    const requestId = randomUUID();
    return new Promise((resolve) => {
      session.pending.set(requestId, { resolve });
      // The agent withdrew the request (for example, its turn was cancelled).
      signal.addEventListener("abort", () => this.resolvePermission(session.sessionId, requestId, null), {
        once: true,
      });
      session.push({ kind: "permission", requestId, toolCall: request.toolCall, options: request.options });
      this.broadcastSessions();
      this.attention({
        sessionId: session.sessionId,
        kind: "permission",
        title: `${session.title || shortPath(session.cwd)} needs permission`,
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

  // ---- helpers -------------------------------------------------------------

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
    for (const p of this.presence.values()) if (p.visible && p.sessionId === attention.sessionId) return;
    this.onAttention(attention);
  }

  private broadcastSessions(): void {
    const message: ServerMessage = { type: "sessions", sessions: this.liveSessions() };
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
      inlined.push(`<file name="${file.name}">\n${content.toString("utf8")}\n</file>`);
    }
  }
  return [{ type: "text", text: inlined.length ? `${text}\n\n${inlined.join("\n\n")}` : text }, ...blocks];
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
