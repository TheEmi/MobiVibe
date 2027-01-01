import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { api } from "../lib/api.ts";
import type { Item } from "../lib/transcript.ts";
import { connection, openSessionView, requestTab, rewindTo, showError, state } from "../lib/store.ts";
import type { ChangedFile } from "../../../shared/protocol.ts";
import { UnifiedDiff } from "./UnifiedDiff.tsx";
import { Icon } from "./Icon.tsx";

type CheckpointItem = Extract<Item, { kind: "checkpoint" }>;
type RewindItem = Extract<Item, { kind: "rewind" }>;

const STATUS_LABEL = { A: "added", M: "changed", D: "deleted" } as const;

/** The files a turn changed: open each one's diff, or undo the whole turn. */
export function CheckpointCard(props: { sessionId: string; item: CheckpointItem }) {
  const running = () => state.sessions.find((s) => s.sessionId === props.sessionId)?.running ?? false;

  const undo = () => {
    const n = props.item.files.length;
    const ok = confirm(
      props.item.shared.length
        ? `Put back the files this turn's tools changed, as they were before it?\n\n` +
            `${props.item.shared.join(", ")} also worked in this folder, so files only it changed are left alone. ` +
            "You can undo the rewind afterwards."
        : `Put ${n === 1 ? "this file" : `these ${n} files`} back as they were before this turn?\n\n` +
            "Everything changed in this folder since then is undone too, by the agent or by you. " +
            "You can undo the rewind afterwards.",
    );
    if (ok && !rewindTo(props.sessionId, props.item.before)) showError("Not connected to the gateway");
  };

  return (
    <div class="turn-card">
      <div class="turn-head">
        <span class="turn-title">
          {props.item.files.length} {props.item.files.length === 1 ? "file" : "files"} changed
        </span>
        <button class="btn small" disabled={running()} onClick={undo} title="Rewind files to before this turn">
          <Icon name="undo" size={14} /> Undo turn
        </button>
      </div>
      <Show when={props.item.shared.length}>
        <div class="turn-note small muted">
          {props.item.shared.join(", ")} also changed files in this folder during this turn: some of these changes may be its.
        </div>
      </Show>
      <FileDiffs sessionId={props.sessionId} files={props.item.files} from={props.item.before} to={props.item.after} />
    </div>
  );
}

/** A rewind: which files went back, and a way to undo it. */
export function RewindCard(props: { sessionId: string; item: RewindItem }) {
  const running = () => state.sessions.find((s) => s.sessionId === props.sessionId)?.running ?? false;
  const redo = () => {
    if (!rewindTo(props.sessionId, props.item.from)) showError("Not connected to the gateway");
  };
  return (
    <div class="turn-card rewound">
      <div class="turn-head">
        <span class="turn-title">
          <Icon name="undo" size={14} /> Rewound {props.item.files.length} {props.item.files.length === 1 ? "file" : "files"}
        </span>
        <Show when={props.item.files.length > 0}>
          <button class="btn small" disabled={running()} onClick={redo}>
            Undo rewind
          </button>
        </Show>
      </div>
      <Show when={props.item.skipped.length}>
        <div class="turn-note small muted">
          Left {props.item.skipped.length} {props.item.skipped.length === 1 ? "file" : "files"} alone that another session in this
          folder changed: {props.item.skipped.slice(0, 5).join(", ")}
          {props.item.skipped.length > 5 ? "…" : ""}
        </div>
      </Show>
      <FileDiffs sessionId={props.sessionId} files={props.item.files} from={props.item.from} to={props.item.to} />
    </div>
  );
}

/** This session continues an earlier one. */
export function ContinuedCard(props: { item: Extract<Item, { kind: "continued" }> }) {
  const exists = () => state.sessions.some((s) => s.sessionId === props.item.fromSessionId);
  return (
    <div class="notice info">
      Continues{" "}
      <Show when={exists()} fallback={<b>{props.item.title ?? "an earlier session"}</b>}>
        <button class="link-btn" onClick={() => openSessionView(props.item.fromSessionId)}>
          {props.item.title ?? "an earlier session"}
        </button>
      </Show>
      . The agent gets that conversation with your first message.
    </div>
  );
}

/** An agent's review of the session's changes: the findings, and a way to them in the Git tab. */
export function ReviewCard(props: { sessionId: string; item: Extract<Item, { kind: "review" }> }) {
  const counts = createMemo(() => {
    const c: Record<string, number> = {};
    for (const f of props.item.findings) c[f.severity ?? "note"] = (c[f.severity ?? "note"] ?? 0) + 1;
    return Object.entries(c).map(([k, n]) => `${n} ${k}${n === 1 || k === "risk" || k === "nit" ? "" : "s"}`);
  });
  return (
    <div class={["notice", props.item.status === "failed" ? "warning" : "info", "review-card"]}>
      <Switch>
        <Match when={props.item.status === "running"}>
          <span class="dot running" /> An agent is reviewing the changes…
        </Match>
        <Match when={props.item.status === "failed"}>Review failed: {props.item.error}</Match>
        <Match when={props.item.status === "done"}>
          <div>
            <b>{props.item.reviewer ?? "Agent"} review</b>
            {counts().length ? `: ${counts().join(", ")}` : ": nothing to flag"}
          </div>
          <Show when={props.item.summary}>
            <div class="small">{props.item.summary}</div>
          </Show>
          <Show when={props.item.findings.length}>
            <ul class="findings small">
              <For each={props.item.findings.slice(0, 5)}>
                {(f) => (
                  <li class={`sev-${f.severity ?? "risk"}`}>
                    <code>
                      {f.path}
                      {f.line ? `:${f.line}` : ""}
                    </code>{" "}
                    {f.text}
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <button class="link-btn" onClick={() => requestTab({ sessionId: props.sessionId, tab: "git", view: "review", at: Date.now() })}>
            Open in Review
          </button>
        </Match>
      </Switch>
    </div>
  );
}

function FileDiffs(props: { sessionId: string; files: ChangedFile[]; from: string; to: string }) {
  const [open, setOpen] = createSignal<string | null>(null);
  const [diff, setDiff] = createSignal<string | null>(null);

  const toggle = async (path: string) => {
    if (open() === path) return setOpen(null);
    setOpen(path);
    setDiff(null);
    try {
      const result = await api.checkpointDiff(connection(), props.sessionId, props.from, props.to, path);
      if (open() === path) setDiff(result.diff);
    } catch (error) {
      setOpen(null);
      showError(error);
    }
  };

  return (
    <ul class="turn-files">
      <For each={props.files.slice(0, 50)}>
        {(file) => (
          <li>
            <button class="turn-file" aria-expanded={open() === file.path ? "true" : "false"} onClick={() => void toggle(file.path)}>
              <span class={["git-code", `code-${file.status}`]} title={STATUS_LABEL[file.status]}>
                {file.status}
              </span>
              <bdi dir="ltr" class="turn-path">{file.path}</bdi>
            </button>
            <Show when={open() === file.path}>
              <Show when={diff() !== null} fallback={<div class="empty small">Loading…</div>}>
                <UnifiedDiff diff={diff()!} />
              </Show>
            </Show>
          </li>
        )}
      </For>
      <Show when={props.files.length > 50}>
        <li class="small muted">and {props.files.length - 50} more</li>
      </Show>
    </ul>
  );
}
