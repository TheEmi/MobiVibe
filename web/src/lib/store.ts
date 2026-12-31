import { createSignal, createStore, reconcile } from "solid-js";
import { api, loadConnection, saveConnection, wsUrl, type Connection } from "./api.ts";
import { applyEvents, emptyView, type SessionView } from "./transcript.ts";
import {
  WS_PROTOCOL,
  type ClientMessage,
  type HarnessInfo,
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
}

window.addEventListener("hashchange", () => setActiveSession(routeSession()));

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
    for (const [sessionId, since] of followed) send({ type: "subscribe", sessionId, since });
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
    case "sessions":
      // Reconcile so unchanged sessions keep their identity and their rows aren't rebuilt.
      setState((s) => {
        reconcile(message.sessions, "sessionId")(s.sessions);
      });
      return;
    case "events": {
      const { sessionId, events, reset = false } = message;
      setState((s) => {
        const view = (s.views[sessionId] ??= emptyView());
        applyEvents(view, events, reset);
        followed.set(sessionId, view.lastSeq);
      });
      return;
    }
    case "error":
      showError(message.message);
      return;
  }
}

/** Follow a session: get its history and live events. Safe to call repeatedly. */
export function follow(sessionId: string): void {
  if (followed.has(sessionId)) return;
  followed.set(sessionId, 0);
  send({ type: "subscribe", sessionId, since: 0 });
}

export function sendPrompt(sessionId: string, text: string): boolean {
  return send({ type: "prompt", sessionId, text });
}

export function cancelTurn(sessionId: string): void {
  send({ type: "cancel", sessionId });
}

export function answerPermission(sessionId: string, requestId: string, optionId: string | null): void {
  send({ type: "permission", sessionId, requestId, optionId });
}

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
  // Phones suspend background tabs: reconnect right away when the app comes back.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && current && !socket) {
      retryDelay = 500;
      connectSocket();
    }
  });
}
