// Turns a session's event log into a transcript the UI can render.
// Pure functions over plain objects: the store calls them on its draft.
import { reconcile } from "solid-js";
import type {
  ContentBlock,
  PlanEntry,
  SessionConfigOption,
  SessionModeState,
  ToolCallContent,
  ToolCallLocation,
  ToolKind,
} from "@agentclientprotocol/sdk";
import type {
  Capture,
  ReviewFinding, ChangedFile, GatewayEvent, PermissionOption, SeqEvent } from "../../../shared/protocol.ts";

export type Item =
  | { kind: "user"; text: string; attachments: string[] }
  | { kind: "agent"; text: string; messageId: string | null }
  | { kind: "thought"; text: string; messageId: string | null }
  | {
      kind: "tool";
      toolCallId: string;
      title: string;
      toolKind: ToolKind | null;
      status: string;
      content: ToolCallContent[];
      locations: ToolCallLocation[];
      rawInput: unknown;
    }
  | {
      kind: "permission";
      requestId: string;
      title: string;
      options: PermissionOption[];
      /** undefined = waiting, null = cancelled, string = chosen option id */
      answer: string | null | undefined;
      /** Answered by the session's approval policy. */
      auto: boolean;
    }
  /** What a turn changed, with the checkpoints around it. */
  | { kind: "checkpoint"; before: string; after: string; files: ChangedFile[]; shared: string[] }
  | { kind: "rewind"; to: string; from: string; files: ChangedFile[]; skipped: string[] }
  | { kind: "continued"; fromSessionId: string; title: string | null }
  | { kind: "capture"; capture: Capture }
  | {
      kind: "review";
      id: string;
      status: "running" | "done" | "failed";
      findings: ReviewFinding[];
      summary: string | null;
      reviewer: string | null;
      error: string | null;
    }
  | { kind: "notice"; severity: "info" | "warning" | "error"; text: string }
  | { kind: "stop"; reason: string };

export interface SessionView {
  items: Item[];
  plan: PlanEntry[];
  usage: { used: number; size: number; cost: string | null } | null;
  /** The latest finished agent review: its findings show in the Review view. */
  lastReview: { id: string; findings: ReviewFinding[]; summary: string | null; reviewer: string | null } | null;
  /** Tokens this session's turns used, added up from what the harness reports per turn. */
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; turns: number } | null;
  commands: { name: string; description: string }[];
  /** Model, thinking level and other settings the harness offers. */
  configOptions: SessionConfigOption[];
  modes: SessionModeState | null;
  /** Highest event seq applied. */
  lastSeq: number;
}

export function emptyView(): SessionView {
  return { items: [], plan: [], usage: null, tokens: null, lastReview: null, commands: [], configOptions: [], modes: null, lastSeq: 0 };
}

export function applyEvents(view: SessionView, events: SeqEvent[], reset: boolean): void {
  if (reset) {
    view.items = [];
    view.plan = [];
    view.usage = null;
    view.tokens = null;
    view.lastReview = null;
    view.lastSeq = 0;
  }
  for (const { seq, event } of events) {
    if (seq <= view.lastSeq) continue;
    applyEvent(view, event);
    view.lastSeq = seq;
  }
}

function applyEvent(view: SessionView, event: GatewayEvent): void {
  const items = view.items;
  const last = items[items.length - 1];

  switch (event.kind) {
    case "prompt":
      items.push({ kind: "user", text: event.text, attachments: event.attachments ?? [] });
      return;

    case "config":
      // Merge rather than replace, so unchanged options keep their identity and rows.
      reconcile(event.configOptions, "id")(view.configOptions);
      if (view.modes && event.modes) {
        view.modes.currentModeId = event.modes.currentModeId;
        reconcile(event.modes.availableModes, "id")(view.modes.availableModes);
      } else {
        view.modes = event.modes;
      }
      return;

    case "turn_end":
      if (event.usage) {
        const t = (view.tokens ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 });
        t.input += event.usage.inputTokens;
        t.output += event.usage.outputTokens;
        t.cacheRead += event.usage.cachedReadTokens ?? 0;
        t.cacheWrite += event.usage.cachedWriteTokens ?? 0;
        t.turns += 1;
      }
      if (event.stopReason !== "end_turn") items.push({ kind: "stop", reason: STOP_LABELS[event.stopReason] ?? event.stopReason });
      return;

    case "error":
      items.push({ kind: "notice", severity: "error", text: event.message });
      return;

    case "permission":
      items.push({
        kind: "permission",
        requestId: event.requestId,
        title: event.toolCall.title ?? findTool(items, event.toolCall.toolCallId)?.title ?? "Tool call",
        options: event.options,
        answer: undefined,
        auto: false,
      });
      return;

    case "permission_resolved": {
      const item = items.find((i) => i.kind === "permission" && i.requestId === event.requestId);
      if (item?.kind === "permission") {
        item.answer = event.optionId;
        item.auto = Boolean(event.auto);
      }
      return;
    }

    case "checkpoint":
      items.push({ kind: "checkpoint", before: event.before, after: event.after, files: event.files, shared: event.shared ?? [] });
      return;

    case "rewind":
      items.push({ kind: "rewind", to: event.to, from: event.from, files: event.files, skipped: event.skipped ?? [] });
      return;

    case "continued":
      items.push({ kind: "continued", fromSessionId: event.fromSessionId, title: event.title });
      return;

    case "capture":
      items.push({ kind: "capture", capture: event.capture });
      return;

    case "review": {
      // Updates to the same review replace its card's contents.
      const existing = items.find((i): i is Extract<Item, { kind: "review" }> => i.kind === "review" && i.id === event.id);
      const next = {
        kind: "review" as const,
        id: event.id,
        status: event.status,
        findings: event.findings ?? [],
        summary: event.summary ?? null,
        reviewer: event.reviewer ?? null,
        error: event.error ?? null,
      };
      if (existing) Object.assign(existing, next);
      else items.push(next);
      view.lastReview = event.status === "done" ? next : view.lastReview;
      return;
    }

    case "update":
      break;
  }

  const update = event.update;
  switch (update.sessionUpdate) {
    case "user_message_chunk": {
      const text = blockText(update.content);
      if (last?.kind === "user") last.text += text;
      else items.push({ kind: "user", text, attachments: [] });
      return;
    }

    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const kind = update.sessionUpdate === "agent_message_chunk" ? "agent" : "thought";
      const text = blockText(update.content);
      const messageId = update.messageId ?? null;
      if (last?.kind === kind && (messageId === null || last.messageId === null || last.messageId === messageId)) {
        last.text += text;
      } else {
        items.push({ kind, text, messageId });
      }
      return;
    }

    case "tool_call": {
      const existing = findTool(items, update.toolCallId);
      const fields = {
        title: update.title,
        toolKind: update.kind ?? null,
        status: update.status ?? "pending",
        content: update.content ?? [],
        locations: update.locations ?? [],
        rawInput: update.rawInput,
      };
      if (existing) Object.assign(existing, fields);
      else items.push({ kind: "tool", toolCallId: update.toolCallId, ...fields });
      return;
    }

    case "tool_call_update": {
      const tool = findTool(items, update.toolCallId);
      if (!tool) return;
      if (update.title != null) tool.title = update.title;
      if (update.kind != null) tool.toolKind = update.kind;
      if (update.status != null) tool.status = update.status;
      if (update.content != null) tool.content = update.content;
      if (update.locations != null) tool.locations = update.locations;
      if (update.rawInput !== undefined) tool.rawInput = update.rawInput;
      return;
    }

    case "plan":
      view.plan = update.entries;
      return;

    case "usage_update": {
      const usage = {
        used: update.used,
        size: update.size,
        cost: update.cost ? `${update.cost.amount.toFixed(2)} ${update.cost.currency}` : null,
      };
      // Assign the fields rather than replacing the object, so only changed values re-render.
      if (view.usage) Object.assign(view.usage, usage);
      else view.usage = usage;
      return;
    }

    case "available_commands_update":
      view.commands = update.availableCommands.map((c) => ({ name: c.name, description: c.description }));
      return;

    case "notice":
      items.push({
        kind: "notice",
        severity: update.severity === "error" ? "error" : update.severity === "warning" ? "warning" : "info",
        text: update.description ? `${update.title}: ${update.description}` : update.title,
      });
      return;

    default:
      // Modes, config options, compaction, subagents: not shown yet.
      return;
  }
}

const STOP_LABELS: Record<string, string> = {
  cancelled: "Stopped",
  refusal: "The agent refused to continue",
  max_tokens: "Stopped: hit the output token limit",
  max_turn_requests: "Stopped: hit the turn limit",
};

function findTool(items: Item[], toolCallId: string): Extract<Item, { kind: "tool" }> | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "tool" && item.toolCallId === toolCallId) return item;
  }
  return undefined;
}

export function blockText(block: ContentBlock): string {
  switch (block.type) {
    case "text":
      return block.text;
    case "resource_link":
      return `[${block.title ?? block.name}](${block.uri})`;
    case "resource":
      return "text" in block.resource ? block.resource.text : `(${block.resource.uri})`;
    case "image":
      return "(image)";
    case "audio":
      return "(audio)";
    default:
      return "";
  }
}
