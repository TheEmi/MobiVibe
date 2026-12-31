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
  /** What the harness accepts in prompts besides text. */
  accepts: { images: boolean; files: boolean };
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

/** Gateway → client over the WebSocket. */
export type ServerMessage =
  /** Events for a session. With `reset`, discard what you have and rebuild from these. */
  | { type: "events"; sessionId: string; events: SeqEvent[]; reset?: boolean }
  /** The current list of live sessions; sent on connect and whenever it changes. */
  | { type: "sessions"; sessions: SessionSummary[] }
  | { type: "error"; message: string; sessionId?: string }
  | { type: "term_output"; sessionId: string; data: string; replay?: boolean }
  | { type: "term_exit"; sessionId: string; code: number };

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
