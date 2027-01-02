import { createSignal, createStore, reconcile } from "solid-js";
import { api, loadConnection, saveConnection, wsUrl, type Connection } from "./api.ts";
import { notifyLocal, onBackButton, onNotificationAction, onNotificationOpen, platformKind, setBadge } from "./platform.ts";
import { applyEvents, emptyView, type SessionView } from "./transcript.ts";
import {
  WS_PROTOCOL,
  type ApprovalPolicy,
  type Attachment,
  type ClientMessage,
  type HarnessInfo,
  type SeqEvent,
  type ServerMessage,
  type SessionSummary,
} from "../../../shared/protocol.ts";

// A client-only app, so app-wide state can live at module scope.

interface AppState {
  conn: Connection | null;
  /** WebSocket state. */
  link: "offline" | "connecting" | "online";
  harnesses: HarnessInfo[];
  sessions: SessionSummary[];
  views: Record<string, SessionView>;
  toast: string | null;
}

export const [state, setState] = createStore<AppState>({
  conn: null,
  link: "offline",
  harnesses: [],
  sessions: [],
  views: {},
  toast: null,
});

// ---- routing: #/s/<sessionId> ---------------------------------------------

function routeSession(): string | null {
  const match = /^#\/s\/(.+)$/.exec(location.hash);
  return match ? decodeURIComponent(match[1]!) : null;
}

const [activeSession, setActiveSession] = createSignal<string | null>(null);
export { activeSession };

export function openSessionView(sessionId: string | null): void {
  location.hash = sessionId ? `#/s/${encodeURIComponent(sessionId)}` : "#/";
  setDrawerOpen(false);
}

/** On phones the session list is a drawer over the screen. */
export const [drawerOpen, setDrawerOpen] = createSignal(false);

/** Ask a session's view to show a tab (and, for the Git tab, one of its views). */
export const [tabRequest, requestTab] = createSignal<{ sessionId: string; tab: string; view?: string; at: number } | null>(null);

window.addEventListener("hashchange", () => {
  setActiveSession(routeSession());
  sendPresence();
});

// ---- toast -----------------------------------------------------------------

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function showError(error: unknown): void {
  const text = error instanceof Error ? error.message : String(error);
  setState((s) => {
    s.toast = text;
  });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => setState((s) => void (s.toast = null)), 6000);
}

// ---- socket ----------------------------------------------------------------

/** The active connection, mirrored outside the store: store writes only show after a flush. */
let current: Connection | null = null;
let socket: WebSocket | null = null;
let retryDelay = 500;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
/** Sessions this client follows, with the last seq applied, mirrored outside the store for the socket. */
const followed = new Map<string, number>();

function send(message: ClientMessage): boolean {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(message));
  return true;
}

/** Tell the gateway whether we're on screen and which session we show, so it skips pushes for it. */
function sendPresence(): void {
  send({ type: "presence", visible: document.visibilityState === "visible", sessionId: routeSession() });
}

function connectSocket(): void {
  const conn = current;
  if (!conn) return;
  clearTimeout(retryTimer);
  setState((s) => void (s.link = "connecting"));

  const ws = new WebSocket(wsUrl(conn), [WS_PROTOCOL, conn.token]);
  socket = ws;
  let opened = false;

  ws.onopen = () => {
    opened = true;
    retryDelay = 500;
    setState((s) => void (s.link = "online"));
    sendPresence();
    for (const [sessionId, since] of followed) send({ type: "subscribe", sessionId, since });
    for (const listener of reconnectListeners) listener();
    void refreshHarnesses();
  };

  ws.onmessage = (message) => handleServerMessage(JSON.parse(message.data as string) as ServerMessage);

  ws.onclose = () => {
    if (socket !== ws) return; // replaced by a newer socket
    socket = null;
    setState((s) => void (s.link = "offline"));
    if (!opened) void checkToken();
    retryTimer = setTimeout(connectSocket, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10_000);
  };
}

/** A socket that never opened may mean the token is wrong: ask the REST API, which says so plainly. */
async function checkToken(): Promise<void> {
  const conn = current;
  if (!conn) return;
  try {
    await api.harnesses(conn);
  } catch (error) {
    if ((error as { status?: number }).status === 401) {
      showError("The gateway rejected the token.");
      disconnect();
    }
  }
}

function handleServerMessage(message: ServerMessage): void {
  switch (message.type) {
    case "sessions": {
      // Sessions deleted, possibly from another device: stop following them, leave their screen.
      const ids = new Set(message.sessions.map((s) => s.sessionId));
      for (const old of state.sessions) {
        if (ids.has(old.sessionId)) continue;
        forgetSession(old.sessionId);
        if (routeSession() === old.sessionId) openSessionView(null);
      }
      // Reconcile so unchanged sessions keep their identity and their rows aren't rebuilt.
      setState((s) => {
        reconcile(message.sessions, "sessionId")(s.sessions);
      });
      setBadge(message.sessions.filter((s) => s.pendingPermissions > 0).length);
      // The desktop and phone apps watch every session so they can notify about any of them.
      if (platformKind !== "web") for (const s of message.sessions) if (s.live) follow(s.sessionId);
      return;
    }
    case "events": {
      const { sessionId, events, reset = false } = message;
      if (!reset) notifyAbout(sessionId, events);
      setState((s) => {
        // Read the view back through the store: `??=` would hand back the plain object, not the store's proxy.
        if (!s.views[sessionId]) s.views[sessionId] = emptyView();
        const view = s.views[sessionId]!;
        applyEvents(view, events, reset);
        followed.set(sessionId, view.lastSeq);
      });
      return;
    }
    case "term_output":
    case "term_exit":
      terminalListeners.get(message.sessionId)?.(message);
      return;
    case "voice_status":
    case "voice_text":
    case "voice_error":
      voiceListeners.get(message.id)?.(message);
      return;
    case "error":
      showError(message.message);
      return;
  }
}

/** Desktop and phone apps notify locally; in a browser the gateway's Web Push does it. */
function notifyAbout(sessionId: string, events: SeqEvent[]): void {
  if (platformKind === "web") return;
  if (document.visibilityState === "visible" && routeSession() === sessionId) return;
  const since = followed.get(sessionId) ?? 0;
  const session = state.sessions.find((s) => s.sessionId === sessionId);
  const name = session?.title || session?.cwd.split("/").pop() || "A session";
  for (const { seq, event } of events) {
    if (seq <= since) continue;
    // The session's own choice: everything, only what needs you, or nothing.
    if (session?.notify === "off" || (session?.notify === "needs" && event.kind === "turn_end")) continue;
    if (event.kind === "permission") {
      // Answer right from the notification: action ids carry the request and the option.
      const actions = event.options.slice(0, 3).map((o) => ({
        id: `perm:${event.requestId}:${o.optionId}`,
        title: o.name,
        destructive: o.kind.startsWith("reject"),
      }));
      void notifyLocal(`${name} needs permission`, event.toolCall.title ?? "", sessionId, actions);
    }
    else if (event.kind === "turn_end" && event.stopReason !== "cancelled") void notifyLocal(`${name} is done`, "", sessionId);
    else if (event.kind === "error") void notifyLocal(`${name} failed`, event.message, sessionId);
  }
}

/** Follow a session: get its history and live events. Safe to call repeatedly. */
export function follow(sessionId: string): void {
  if (followed.has(sessionId)) return;
  followed.set(sessionId, 0);
  send({ type: "subscribe", sessionId, since: 0 });
}

export function sendPrompt(sessionId: string, text: string, attachments: Attachment[] = []): boolean {
  return send({ type: "prompt", sessionId, text, attachments });
}

export function cancelTurn(sessionId: string): void {
  send({ type: "cancel", sessionId });
}

export function answerPermission(sessionId: string, requestId: string, optionId: string | null): void {
  send({ type: "permission", sessionId, requestId, optionId });
}

export function setConfigOption(sessionId: string, configId: string, value: string | boolean): void {
  send({ type: "set_config", sessionId, configId, value });
}

export function setMode(sessionId: string, modeId: string): void {
  send({ type: "set_mode", sessionId, modeId });
}

export function setApprovals(sessionId: string, policy: ApprovalPolicy): void {
  send({ type: "set_approvals", sessionId, policy });
}

/** Put the session folder's files back as they were at a checkpoint. */
export function rewindTo(sessionId: string, to: string): boolean {
  return send({ type: "rewind", sessionId, to });
}

/** Drop the views of sessions that no longer exist (deleted from any device). */
export function forgetSession(sessionId: string): void {
  followed.delete(sessionId);
  send({ type: "unsubscribe", sessionId });
  setState((s) => void delete s.views[sessionId]);
}

// ---- dictation ---------------------------------------------------------------

export type VoiceMessage = Extract<ServerMessage, { type: "voice_status" | "voice_text" | "voice_error" }>;
const voiceListeners = new Map<string, (message: VoiceMessage) => void>();

/** A dictation stream to the gateway: send PCM pieces, then stop (final text) or cancel. */
export function voiceStream(onMessage: (message: VoiceMessage) => void) {
  const id = crypto.randomUUID();
  voiceListeners.set(id, (message) => {
    if (message.type === "voice_error" || (message.type === "voice_text" && message.done)) voiceListeners.delete(id);
    onMessage(message);
  });
  if (!send({ type: "voice_start", id })) {
    voiceListeners.delete(id);
    throw new Error("Not connected to the gateway");
  }
  return {
    audio: (data: string) => send({ type: "voice_audio", id, data }),
    stop: () => send({ type: "voice_stop", id }),
    cancel: () => {
      voiceListeners.delete(id);
      send({ type: "voice_cancel", id });
    },
  };
}

// ---- terminals ---------------------------------------------------------------

type TerminalMessage = Extract<ServerMessage, { type: "term_output" | "term_exit" }>;
const terminalListeners = new Map<string, (message: TerminalMessage) => void>();
const reconnectListeners = new Set<() => void>();

/**
 * Attach a terminal view to a session's shell, starting one if needed.
 * `reopen` starts a new shell after the old one exited; `detach` stops listening.
 */
export function attachTerminal(
  sessionId: string,
  size: () => { cols: number; rows: number },
  onMessage: (message: TerminalMessage) => void,
): { reopen: () => void; detach: () => void } {
  const open = () => void send({ type: "term_open", sessionId, ...size() });
  terminalListeners.set(sessionId, onMessage);
  reconnectListeners.add(open);
  open();
  return {
    reopen: open,
    detach: () => {
      terminalListeners.delete(sessionId);
      reconnectListeners.delete(open);
    },
  };
}

export const terminal = {
  input: (sessionId: string, data: string) => send({ type: "term_input", sessionId, data }),
  resize: (sessionId: string, cols: number, rows: number) => send({ type: "term_resize", sessionId, cols, rows }),
  close: (sessionId: string) => send({ type: "term_close", sessionId }),
};

// ---- connection ------------------------------------------------------------

export async function refreshHarnesses(): Promise<void> {
  const conn = current;
  if (!conn) return;
  try {
    const harnesses = await api.harnesses(conn);
    setState((s) => void (s.harnesses = harnesses));
  } catch (error) {
    showError(error);
  }
}

/** The active connection, for REST calls. */
export function connection(): Connection {
  if (!current) throw new Error("Not connected");
  return current;
}

export function connect(conn: Connection): void {
  saveConnection(conn);
  current = conn;
  setState((s) => void (s.conn = conn));
  connectSocket();
}

export function disconnect(): void {
  saveConnection(null);
  current = null;
  const ws = socket;
  socket = null;
  ws?.close();
  clearTimeout(retryTimer);
  followed.clear();
  setState((s) => {
    s.conn = null;
    s.link = "offline";
    s.sessions = [];
    s.views = {};
  });
}

/** Call once at startup. */
export function boot(): void {
  setActiveSession(routeSession());
  const conn = loadConnection();
  if (conn) connect(conn);
  void onNotificationOpen((sessionId) => openSessionView(sessionId));
  void onBackButton(() => {
    if (document.querySelector(".modal-bg")) return false; // dialogs close with their own button
    if (!routeSession()) return false;
    openSessionView(null);
    return true;
  });
  onNotificationAction((sessionId, actionId) => {
    const [kind, requestId, ...option] = actionId.split(":");
    if (kind === "perm" && requestId) answerPermission(sessionId, requestId, option.join(":"));
  });
  document.addEventListener("visibilitychange", () => {
    sendPresence();
    // Phones suspend background tabs: reconnect right away when the app comes back.
    if (document.visibilityState === "visible" && current && !socket) {
      retryDelay = 500;
      connectSocket();
    }
  });
}
