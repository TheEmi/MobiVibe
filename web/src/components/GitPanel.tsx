import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { api } from "../lib/api.ts";
import { connection, showError, state } from "../lib/store.ts";
import type { GitFile, GitResult, GitStatus } from "../../../shared/protocol.ts";
import { UnifiedDiff } from "./UnifiedDiff.tsx";
import { Icon } from "./Icon.tsx";

const LABELS: Record<string, string> = {
  M: "modified",
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  U: "conflict",
  T: "type changed",
  "?": "new",
};

export function GitPanel(props: { sessionId: string }) {
  const [status, setStatus] = createSignal<GitStatus | null>(null);
  const [selected, setSelected] = createSignal<{ path: string; staged: boolean; diff: string } | null>(null);
  const [message, setMessage] = createSignal("");
  const [busy, setBusy] = createSignal<string | null>(null);
  const [output, setOutput] = createSignal<GitResult | null>(null);

  const running = createMemo(() => state.sessions.find((s) => s.sessionId === props.sessionId)?.running ?? false);

  async function refresh() {
    try {
      setStatus(await api.gitStatus(connection(), props.sessionId));
    } catch (error) {
      showError(error);
    }
  }

  onSettled(() => {
    void refresh();
  });
  // The agent just finished a turn: it has probably changed files.
  createEffect(
    () => running(),
    (isRunning) => {
      if (!isRunning) void refresh();
    },
    { defer: true },
  );

  const staged = createMemo(() => (status()?.files ?? []).filter((f) => f.index !== "." && f.index !== "?"));
  const changed = createMemo(() => (status()?.files ?? []).filter((f) => f.worktree !== "."));

  async function run(label: string, op: () => Promise<GitResult | void>) {
    setBusy(label);
    try {
      const result = await op();
      if (result) setOutput(result.ok && !result.output ? null : result);
      await refresh();
      return result;
    } catch (error) {
      showError(error);
    } finally {
      setBusy(null);
    }
  }

  async function showDiff(file: GitFile, isStaged: boolean) {
    try {
      const { diff } = await api.gitDiff(connection(), props.sessionId, file.path, isStaged);
      setSelected({ path: file.path, staged: isStaged, diff });
    } catch (error) {
      showError(error);
    }
  }

  const stage = (paths: string[], unstage = false) =>
    run(unstage ? "unstage" : "stage", () => api.gitStage(connection(), props.sessionId, paths, unstage));

  const commit = async () => {
    const result = await run("commit", () => api.gitCommit(connection(), props.sessionId, message()));
    if (result?.ok) setMessage("");
  };

  return (
    <div class="panel git">
      <Show when={selected()} fallback={
        <Show when={status()} fallback={<div class="empty">Loading…</div>}>
          {(st) => (
            <Show when={st().isRepo} fallback={<div class="empty">This folder isn't a git repository.</div>}>
              <div class="git-head">
                <span class="branch"><Icon name="git-branch" size={15} /> {st().branch ?? "detached"}</span>
                <Show when={st().upstream}>
                  <span class="muted small">
                    {st().upstream}
                    {st().ahead ? ` · ↑${st().ahead}` : ""}
                    {st().behind ? ` · ↓${st().behind}` : ""}
                  </span>
                </Show>
                <span class="spacer" />
                <button class="icon-btn" aria-label="Refresh" onClick={() => refresh()}>
                  <Icon name="refresh" size={17} />
                </button>
              </div>

              <div class="git-scroll">
                <Show when={output()}>
                  {(out) => (
                    <pre class={["git-output", { failed: !out().ok }]} onClick={() => setOutput(null)}>
                      {out().output || (out().ok ? "Done" : "Failed")}
                    </pre>
                  )}
                </Show>

                <Section
                  title="Staged"
                  files={staged()}
                  staged
                  action={{ label: "Unstage all", run: () => stage(staged().map((f) => f.path), true) }}
                  onToggle={(f) => stage([f.path], true)}
                  onOpen={(f) => showDiff(f, true)}
                />
                <Section
                  title="Changes"
                  files={changed()}
                  staged={false}
                  action={{ label: "Stage all", run: () => stage(changed().map((f) => f.path)) }}
                  onToggle={(f) => stage([f.path])}
                  onOpen={(f) => showDiff(f, false)}
                />
                <Show when={staged().length === 0 && changed().length === 0}>
                  <div class="empty small">No changes. Working tree clean.</div>
                </Show>
              </div>

              <div class="git-commit">
                <textarea
                  rows={2}
                  placeholder="Commit message"
                  value={message()}
                  onInput={(e) => setMessage(e.currentTarget.value)}
                />
                <div class="git-actions">
                  <button
                    class="btn primary"
                    disabled={!!busy() || staged().length === 0 || !message().trim()}
                    onClick={() => void commit()}
                  >
                    {busy() === "commit" ? "Committing…" : `Commit ${staged().length || ""}`}
                  </button>
                  <button
                    class="btn"
                    disabled={!!busy()}
                    onClick={() => void run("push", () => api.gitPush(connection(), props.sessionId))}
                  >
                    {busy() === "push" ? "Pushing…" : st().ahead ? `Push ↑${st().ahead}` : "Push"}
                  </button>
                </div>
              </div>
            </Show>
          )}
        </Show>
      }>
        {(sel) => (
          <div class="viewer">
            <div class="viewer-head">
              <button class="icon-btn" aria-label="Back to changes" onClick={() => setSelected(null)}>
                <Icon name="chevron-left" size={20} />
              </button>
              <code class="viewer-path">{sel().path}</code>
              <span class="chip">{sel().staged ? "staged" : "unstaged"}</span>
            </div>
            <UnifiedDiff diff={sel().diff} />
          </div>
        )}
      </Show>
    </div>
  );
}

function Section(props: {
  title: string;
  files: GitFile[];
  staged: boolean;
  action: { label: string; run: () => void };
  onToggle: (file: GitFile) => void;
  onOpen: (file: GitFile) => void;
}) {
  return (
    <Show when={props.files.length > 0}>
      <div class="git-section">
        <div class="git-section-head">
          <span>
            {props.title} <span class="muted">{props.files.length}</span>
          </span>
          <button class="link-btn" onClick={() => props.action.run()}>
            {props.action.label}
          </button>
        </div>
        <For each={props.files}>
          {(file) => {
            const code = () => (props.staged ? file.index : file.worktree);
            return (
              <div class="git-file">
                <button class="git-file-main" onClick={() => props.onOpen(file)}>
                  <span class={["git-code", `code-${code() === "?" ? "new" : code()}`]} title={LABELS[code()] ?? code()}>
                    {code() === "?" ? "U" : code()}
                  </span>
                  <span class="git-path">{file.path}</span>
                </button>
                <button
                  class="icon-btn small"
                  aria-label={props.staged ? `Unstage ${file.path}` : `Stage ${file.path}`}
                  onClick={() => props.onToggle(file)}
                >
                  <Icon name={props.staged ? "minus" : "plus"} size={15} />
                </button>
              </div>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
