// Wire protocol between the MobiVibe gateway and its clients (web, mobile, desktop).
// The gateway speaks ACP to harnesses and this simpler protocol to clients.
import type {
  PermissionOption,
  SessionUpdate,
  StopReason,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";

export type { PermissionOption, SessionUpdate, StopReason, ToolCallUpdate };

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
}

export interface SessionSummary {
  sessionId: string;
  harnessId: string;
  cwd: string;
  title: string | null;
  updatedAt: string | null;
  /** Open in the gateway now: events are streaming and prompts can be sent. */
  live: boolean;
  /** A prompt turn is in progress. */
  running: boolean;
  /** Permission requests waiting for an answer. */
  pendingPermissions: number;
}

/** One entry in a session's event log. The gateway numbers them with `seq`. */
export type GatewayEvent =
  /** A raw ACP session/update from the harness. */
  | { kind: "update"; update: SessionUpdate }
  /** A prompt a client sent. */
  | { kind: "prompt"; text: string; at: number }
  /** A prompt turn finished. */
  | { kind: "turn_end"; stopReason: StopReason; at: number }
  /** The harness asks for permission to run a tool call. */
  | { kind: "permission"; requestId: string; toolCall: ToolCallUpdate; options: PermissionOption[] }
  /** A permission request was answered (optionId null = cancelled). */
  | { kind: "permission_resolved"; requestId: string; optionId: string | null }
  /** Something went wrong (harness exited, prompt failed, ...). */
  | { kind: "error"; message: string; at: number };

export interface SeqEvent {
  seq: number;
  event: GatewayEvent;
}

/** Client → gateway over the WebSocket. */
export type ClientMessage =
  /** Start receiving a session's events from after `since` (0 = from the beginning). */
  | { type: "subscribe"; sessionId: string; since: number }
  | { type: "unsubscribe"; sessionId: string }
  | { type: "prompt"; sessionId: string; text: string }
  | { type: "cancel"; sessionId: string }
  | { type: "permission"; sessionId: string; requestId: string; optionId: string | null };

/** Gateway → client over the WebSocket. */
export type ServerMessage =
  /** Events for a session. With `reset`, discard what you have and rebuild from these. */
  | { type: "events"; sessionId: string; events: SeqEvent[]; reset?: boolean }
  /** The current list of live sessions; sent on connect and whenever it changes. */
  | { type: "sessions"; sessions: SessionSummary[] }
  | { type: "error"; message: string; sessionId?: string };

/** REST: POST /api/sessions */
export interface CreateSessionBody {
  harnessId: string;
  cwd: string;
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
}

/** WebSocket subprotocol. The token travels as a second subprotocol so it never appears in URLs or logs. */
export const WS_PROTOCOL = "mobivibe.v1";
