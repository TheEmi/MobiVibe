// The Git tab: reviewing what a session changed (with comments for the agent, and an agent
// reviewer), finishing a session's own branch, pull requests, history and branches. The commit
// view (staging, commit, push) is GitPanel.
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { api, ApiError } from "../lib/api.ts";
import { connection, requestTab, sendPrompt, showError, state, tabRequest } from "../lib/store.ts";
import type {
  FinishAction,
  GitBranch,
  GitCommit,
  PullRequestInfo,
  Review,
  ReviewFile,
  ReviewFinding,
  SessionSummary,
} from "../../../shared/protocol.ts";
import { GitPanel } from "./GitPanel.tsx";
import { Icon } from "./Icon.tsx";
import { UnifiedDiff } from "./UnifiedDiff.tsx";

type View = "review" | "commit" | "history" | "branches" | "pr";

/** Comments you're writing, per session: they outlive the tab being closed. */
const drafts = new Map<string, ReturnType<typeof createSignal<ReviewFinding[]>>>();
function draftsOf(sessionId: string) {
  let d = drafts.get(sessionId);
  if (!d) drafts.set(sessionId, (d = createSignal<ReviewFinding[]>([])));
  return d;
}

export function VersionsPanel(props: { sessionId: string }) {
  const summary = createMemo(() => state.sessions.find((s) => s.sessionId === props.sessionId));
  const ws = createMemo(() => summary()?.workspace ?? null);
  const [view, setView] = createSignal<View>("review");
  const [finishing, setFinishing] = createSignal(false);

  // Another part of the app asked for a view (the chat's review card).
  createEffect(
    () => tabRequest(),
    (r) => {
      if (r && r.sessionId === props.sessionId && r.view) setView(r.view as View);
    },
  );

  const views = createMemo(() => {
    const list: { id: View; label: string }[] = [
      { id: "review", label: "Review" },
      { id: "commit", label: "Commit" },
      { id: "history", label: "History" },
      { id: "branches", label: "Branches" },
    ];
    if (ws()?.pr) list.push({ id: "pr", label: "Pull request" });
    return list;
  });

  return (
    <div class="panel versions">
      <Show when={ws()}>
        {(w) => (
          <div class="branch-bar">
            <Icon name="git-branch" size={15} />
            <span class="branch-bar-name">
              <b>{w().branch}</b> <span class="muted">from {short(w().base)}</span>
            </span>
            <Show
              when={!w().finished}
              fallback={<span class="chip">{FINISHED[w().finished!.action]}</span>}
            >
              <button class="btn small primary" disabled={summary()?.running} onClick={() => setFinishing(true)}>
                Finish…
              </button>
            </Show>
          </div>
        )}
      </Show>
      <Show when={!ws()?.finished}>
        <div class="seg" role="tablist">
          <For each={views()}>
            {(v) => (
              <button role="tab" aria-selected={view() === v.id ? "true" : "false"} class={{ active: view() === v.id }} onClick={() => setView(v.id)}>
                {v.label}
              </button>
            )}
          </For>
        </div>
        <div class="versions-body">
          <Show when={view() === "review"}>
            <ReviewView sessionId={props.sessionId} summary={summary()} />
          </Show>
          <Show when={view() === "commit"}>
            <GitPanel sessionId={props.sessionId} />
          </Show>
          <Show when={view() === "history"}>
            <HistoryView sessionId={props.sessionId} />
          </Show>
          <Show when={view() === "branches"}>
            <BranchesView sessionId={props.sessionId} ownBranch={ws()?.branch ?? null} />
          </Show>
          <Show when={view() === "pr"}>
            <PullRequestView sessionId={props.sessionId} />
          </Show>
        </div>
      </Show>
      <Show when={ws()?.finished}>
        {(f) => (
          <div class="empty">
            {FINISHED[f().action]}
            {f().commit ? ` (${f().commit!.slice(0, 8)})` : f().action === "merge" || f().action === "squash" ? " (nothing new to bring in)" : ""}. This
            session's worktree is gone; its chat stays here.
          </div>
        )}
      </Show>
      <Show when={finishing() && summary()}>
        {(s) => <FinishSheet session={s()} onClose={() => setFinishing(false)} onPr={() => setView("pr")} />}
      </Show>
    </div>
  );
}

const FINISHED: Record<FinishAction, string> = {
  merge: "Merged",
  squash: "Squashed and merged",
  keep: "Branch kept",
  discard: "Discarded",
};

function branchOf(sessionId: string): string {
  return state.sessions.find((s) => s.sessionId === sessionId)?.workspace?.branch ?? "The branch";
}

function short(ref: string): string {
  return /^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 8) : ref;
}

// ---- review ----------------------------------------------------------------

interface DiffLine {
  kind: "add" | "del" | "same";
  text: string;
  /** Line number in the new file (null for removed lines). */
  line: number | null;
}

/** A unified diff as hunks, with new-file line numbers. */
function parseHunks(diff: string): { header: string; lines: DiffLine[] }[] {
  const hunks: { header: string; lines: DiffLine[] }[] = [];
  let next = 0;
  for (const text of diff.split("\n")) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(text);
    if (h) {
      next = Number(h[1]);
      hunks.push({ header: h[2]!.trim(), lines: [] });
      continue;
    }
    const hunk = hunks.at(-1);
    if (!hunk || text.startsWith("\\")) continue;
    if (text.startsWith("+")) hunk.lines.push({ kind: "add", text: text.slice(1), line: next++ });
    else if (text.startsWith("-")) hunk.lines.push({ kind: "del", text: text.slice(1), line: null });
    else if (text.startsWith(" ") || text === "") hunk.lines.push({ kind: "same", text: text.slice(1), line: next++ });
  }
  // A trailing empty line from the split isn't part of the diff.
  const last = hunks.at(-1)?.lines;
  if (last?.at(-1)?.kind === "same" && last.at(-1)!.text === "") last.pop();
  return hunks;
}

function ReviewView(props: { sessionId: string; summary: SessionSummary | undefined }) {
  const [review, setReview] = createSignal<Review | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [open, setOpen] = createSignal<Set<string>>(new Set());
  const [comments, setComments] = draftsOf(props.sessionId);
  const [editing, setEditing] = createSignal<{ path: string; line: number | null; text: string } | null>(null);
  const running = () => props.summary?.running ?? false;
  const lastReview = createMemo(() => state.views[props.sessionId]?.lastReview ?? null);
  const reviewing = createMemo(() =>
    (state.views[props.sessionId]?.items ?? []).some((i) => i.kind === "review" && i.status === "running"),
  );

  const load = async () => {
    try {
      setReview(await api.review(connection(), props.sessionId));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  onSettled(() => void load());
  // After each turn, the agent has probably changed things.
  createEffect(
    () => running(),
    (r) => {
      if (!r) void load();
    },
    { defer: true },
  );

  const toggle = (path: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });

  const undo = async (file: ReviewFile, hunk?: number) => {
    const what = hunk === undefined ? `all changes to ${file.path}` : `this change in ${file.path}`;
    if (!confirm(`Undo ${what}? It goes back to how it was in ${review()?.against}.`)) return;
    try {
      setReview(await api.revertChange(connection(), props.sessionId, file.path, hunk));
    } catch (e) {
      showError(e);
    }
  };

  const saveComment = () => {
    const e = editing();
    if (!e || !e.text.trim()) return setEditing(null);
    setComments((list) => [...list, { path: e.path, line: e.line, text: e.text.trim() }]);
    setEditing(null);
  };

  const send = (items: ReviewFinding[], intro: string) => {
    if (running()) return showError("The agent is working. Wait for it to finish, or stop it, first.");
    const lines = items.map((c) => `- \`${c.path}${c.line ? `:${c.line}` : ""}\`${c.severity ? ` (${c.severity})` : ""}: ${c.text}`);
    if (sendPrompt(props.sessionId, `${intro}\n\n${lines.join("\n")}\n\nPlease address these, then tell me what you changed.`)) {
      requestTab({ sessionId: props.sessionId, tab: "chat", at: Date.now() });
      return true;
    }
    return false;
  };

  const sendComments = () => {
    if (send(comments(), "My review comments on your changes:")) setComments([]);
  };

  const askReview = async () => {
    try {
      await api.startReview(connection(), props.sessionId);
    } catch (e) {
      showError(e);
    }
  };

  const notesFor = (path: string, line: number | null) => [
    ...(lastReview()?.findings ?? []).filter((f) => f.path === path && f.line === line).map((f) => ({ ...f, from: "agent" as const })),
    ...comments()
      .map((c, index) => ({ ...c, from: "me" as const, index }))
      .filter((c) => c.path === path && c.line === line),
  ];

  return (
    <div class="review">
      <Show when={error()}>{(e) => <div class="empty">{e()}</div>}</Show>
      <Show when={review()}>
        {(r) => (
          <>
            <div class="review-head">
              <span class="small muted">
                {r().files.length} file{r().files.length === 1 ? "" : "s"} changed since {r().against}
                <Show when={r().commits.length}> · {r().commits.length} commit{r().commits.length === 1 ? "" : "s"}</Show>
                <Show when={r().behind}> · {r().against} has {r().behind} newer</Show>
              </span>
              <span class="spacer" />
              <button class="icon-btn small" aria-label="Refresh" onClick={() => void load()}>
                <Icon name="refresh" size={15} />
              </button>
            </div>

            <div class="review-actions">
              <button class="btn small" disabled={reviewing() || !r().files.length} onClick={() => void askReview()}>
                <Icon name="search" size={15} /> {reviewing() ? "Reviewing…" : "Ask an agent to review"}
              </button>
              <Show when={comments().length}>
                <button class="btn small primary" disabled={running()} onClick={sendComments}>
                  <Icon name="message" size={15} /> Send {comments().length} comment{comments().length === 1 ? "" : "s"} to the agent
                </button>
              </Show>
            </div>

            <Show when={lastReview()}>
              {(lr) => (
                <div class="review-summary">
                  <div class="small">
                    <b>{lr().reviewer ?? "Agent"} review:</b> {lr().summary ?? ""}
                  </div>
                  <Show when={lr().findings.length}>
                    <ul class="findings">
                      <For each={lr().findings}>
                        {(f) => (
                          <li class={`sev-${f.severity ?? "risk"}`}>
                            <span class="sev">{f.severity ?? "note"}</span>{" "}
                            <code>
                              {f.path}
                              {f.line ? `:${f.line}` : ""}
                            </code>{" "}
                            {f.text}
                          </li>
                        )}
                      </For>
                    </ul>
                    <button class="btn small" disabled={running()} onClick={() => send(lr().findings, "An automated review of your changes found:")}>
                      Send these findings to the agent
                    </button>
                  </Show>
                </div>
              )}
            </Show>

            <For each={r().files} fallback={<div class="empty small">No changes yet.</div>}>
              {(file) => (
                <div class="review-file">
                  <div class="review-file-head">
                    <button class="review-file-main" onClick={() => toggle(file.path)}>
                      <Icon name={open().has(file.path) ? "chevron-down" : "chevron-right"} size={14} />
                      <span class={["git-code", `code-${file.status}`]}>{file.status}</span>
                      <span class="git-path">{file.path}</span>
                      <span class="small">
                        <span class="add-n">+{file.additions}</span> <span class="del-n">-{file.deletions}</span>
                      </span>
                    </button>
                    <button class="icon-btn small" aria-label={`Comment on ${file.path}`} onClick={() => setEditing({ path: file.path, line: null, text: "" })}>
                      <Icon name="message" size={14} />
                    </button>
                    <button class="icon-btn small" aria-label={`Undo all changes to ${file.path}`} onClick={() => void undo(file)}>
                      <Icon name="undo" size={14} />
                    </button>
                  </div>
                  <For each={notesFor(file.path, null)}>{(n) => <Note note={n} onRemove={n.from === "me" ? () => setComments((l) => l.filter((_, i) => i !== n.index)) : undefined} />}</For>
                  <Show when={editing()?.path === file.path && editing()?.line === null}>
                    <CommentBox value={editing()!.text} onInput={(text) => setEditing((e) => e && { ...e, text })} onSave={saveComment} onCancel={() => setEditing(null)} />
                  </Show>
                  <Show when={open().has(file.path)}>
                    <Show when={!file.binary} fallback={<div class="empty small">Binary file</div>}>
                      <div class="rdiff">
                        <For each={parseHunks(file.diff)}>
                          {(hunk, h) => (
                            <>
                              <div class="rdiff-hunk">
                                <span class="muted">{hunk.header || `Change ${h() + 1}`}</span>
                                <button class="link-btn" onClick={() => void undo(file, h())}>
                                  Undo this
                                </button>
                              </div>
                              <For each={hunk.lines}>
                                {(l) => (
                                  <>
                                    <div
                                      class={["rl", l.kind]}
                                      onClick={() => l.line !== null && setEditing({ path: file.path, line: l.line, text: "" })}
                                    >
                                      <span class="rl-no">{l.line ?? ""}</span>
                                      <span class="rl-mark">{l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}</span>
                                      <span class="rl-text">{l.text || " "}</span>
                                    </div>
                                    <Show when={l.line !== null}>
                                      <For each={notesFor(file.path, l.line)}>
                                        {(n) => <Note note={n} onRemove={n.from === "me" ? () => setComments((list) => list.filter((_, i) => i !== n.index)) : undefined} />}
                                      </For>
                                      <Show when={editing()?.path === file.path && editing()?.line === l.line}>
                                        <CommentBox value={editing()!.text} onInput={(text) => setEditing((e) => e && { ...e, text })} onSave={saveComment} onCancel={() => setEditing(null)} />
                                      </Show>
                                    </Show>
                                  </>
                                )}
                              </For>
                            </>
                          )}
                        </For>
                      </div>
                    </Show>
                  </Show>
                </div>
              )}
            </For>
            <Show when={r().files.length}>
              <p class="small muted review-tip">Tap a line to comment on it. Comments go to the agent together.</p>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}

function Note(props: { note: ReviewFinding & { from: "me" | "agent" }; onRemove?: () => void }) {
  return (
    <div class={["note", props.note.from, props.note.severity ? `sev-${props.note.severity}` : ""]}>
      <span class="note-who">{props.note.from === "me" ? "You" : props.note.severity ?? "Review"}</span>
      <span class="note-text">{props.note.text}</span>
      <Show when={props.onRemove}>
        <button class="icon-btn small" aria-label="Remove comment" onClick={() => props.onRemove!()}>
          <Icon name="x" size={13} />
        </button>
      </Show>
    </div>
  );
}

function CommentBox(props: { value: string; onInput: (v: string) => void; onSave: () => void; onCancel: () => void }) {
  return (
    <form
      class="comment-box"
      onSubmit={(e) => {
        e.preventDefault();
        props.onSave();
      }}
    >
      <textarea
        ref={(el) => queueMicrotask(() => el.focus())}
        rows={2}
        placeholder="What should the agent change here?"
        value={props.value}
        onInput={(e) => props.onInput(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") props.onCancel();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) props.onSave();
        }}
      />
      <div class="row">
        <button type="button" class="btn small" onClick={() => props.onCancel()}>
          Cancel
        </button>
        <button class="btn small primary" disabled={!props.value.trim()}>
          Add comment
        </button>
      </div>
    </form>
  );
}

// ---- finishing -------------------------------------------------------------

function FinishSheet(props: { session: SessionSummary; onClose: () => void; onPr: () => void }) {
  const ws = props.session.workspace!;
  const [action, setAction] = createSignal<FinishAction | "pr">("squash");
  const [message, setMessage] = createSignal(props.session.title ?? "");
  const [body, setBody] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [conflicts, setConflicts] = createSignal<string[] | null>(null);

  const OPTIONS: { id: FinishAction | "pr"; label: string; detail: string }[] = [
    { id: "squash", label: `Squash into ${short(ws.base)}`, detail: "All its changes as one commit. The session closes." },
    { id: "merge", label: `Merge into ${short(ws.base)}`, detail: "Its commits as they are. The session closes." },
    { id: "pr", label: "Open a pull request", detail: "Pushes the branch. The session stays open for review feedback." },
    { id: "keep", label: "Keep the branch", detail: "Close the session; the branch stays for later." },
    { id: "discard", label: "Discard", detail: "Throw its changes away, branch and all." },
  ];

  const go = async () => {
    const a = action();
    if (a === "discard" && !confirm("Throw away everything this session changed? This can't be undone.")) return;
    setBusy(true);
    setConflicts(null);
    try {
      if (a === "pr") {
        const { url } = await api.openPullRequest(connection(), props.session.sessionId, message(), body());
        if (url) window.open(url, "_blank", "noopener");
        props.onPr();
      } else {
        await api.finishSession(connection(), props.session.sessionId, a, message());
      }
      props.onClose();
    } catch (e) {
      if (e instanceof ApiError && Array.isArray(e.data.conflicts)) setConflicts(e.data.conflicts as string[]);
      else showError(e);
    } finally {
      setBusy(false);
    }
  };

  const resolve = () => {
    const files = conflicts() ?? [];
    const text =
      `Bring the latest ${ws.base} into this branch (git merge ${ws.base}) and resolve the conflicts in ${files.join(", ")}, ` +
      `keeping what both sides meant. Commit the merge, then tell me what you decided.`;
    if (sendPrompt(props.session.sessionId, text)) {
      requestTab({ sessionId: props.session.sessionId, tab: "chat", at: Date.now() });
      props.onClose();
    }
  };

  return (
    <div class="modal-bg" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="modal finish-sheet" role="dialog" aria-label="Finish the session">
        <header class="modal-head">
          <h2>Finish {ws.branch}</h2>
          <button class="icon-btn" aria-label="Close" onClick={() => props.onClose()}>
            <Icon name="x" size={20} />
          </button>
        </header>
        <div class="finish-options">
          <For each={OPTIONS}>
            {(o) => (
              <label class={["finish-option", { on: action() === o.id, danger: o.id === "discard" }]}>
                <input type="radio" name="finish" checked={action() === o.id} onChange={() => setAction(o.id)} />
                <span>
                  <b>{o.label}</b>
                  <span class="small muted">{o.detail}</span>
                </span>
              </label>
            )}
          </For>
        </div>
        <Show when={action() !== "discard"}>
          <input
            placeholder={action() === "pr" ? "Pull request title" : "Commit message"}
            aria-label="Message"
            value={message()}
            onInput={(e) => setMessage(e.currentTarget.value)}
          />
        </Show>
        <Show when={action() === "pr"}>
          <textarea rows={3} placeholder="Description (optional)" value={body()} onInput={(e) => setBody(e.currentTarget.value)} />
        </Show>
        <Show when={conflicts()}>
          {(c) => (
            <div class="notice warning small">
              {ws.base} changed the same lines: {c().join(", ")}. Nothing was changed.
              <button class="btn small" onClick={resolve}>
                Ask the agent to resolve it
              </button>
            </div>
          )}
        </Show>
        <button class={["btn", "wide", action() === "discard" ? "danger" : "primary"]} disabled={busy()} onClick={() => void go()}>
          {busy() ? "Working…" : OPTIONS.find((o) => o.id === action())!.label}
        </button>
      </div>
    </div>
  );
}

// ---- pull request ------------------------------------------------------------

function PullRequestView(props: { sessionId: string }) {
  const [pr, setPr] = createSignal<PullRequestInfo | null | undefined>(undefined);
  const url = () => state.sessions.find((s) => s.sessionId === props.sessionId)?.workspace?.pr?.url ?? null;
  const load = async () => {
    try {
      setPr((await api.pullRequest(connection(), props.sessionId)).pr);
    } catch (e) {
      showError(e);
      setPr(null);
    }
  };
  onSettled(() => {
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => clearInterval(timer);
  });
  const toAgent = (text: string) => {
    if (sendPrompt(props.sessionId, text)) requestTab({ sessionId: props.sessionId, tab: "chat", at: Date.now() });
  };

  return (
    <div class="pr-view">
      <Show when={pr() !== undefined} fallback={<div class="empty small">Loading…</div>}>
        <Show
          when={pr()}
          fallback={
            <div class="empty small">
              {branchOf(props.sessionId)} is pushed to origin.{" "}
              <Show when={url()}>
                {(u) => (
                  <a href={u()} target="_blank" rel="noopener noreferrer">
                    Open it on your git host
                  </a>
                )}
              </Show>
              <Show when={!url()}>Open a pull request for it on your git host's website. </Show>
              (Status, checks and comments show here for GitHub, with the GitHub CLI signed in.)
            </div>
          }
        >
          {(p) => (
            <>
              <div class="pr-head">
                <a href={p().url} target="_blank" rel="noopener noreferrer">
                  <b>
                    #{p().number} {p().title}
                  </b>
                </a>
                <span class="chip">{p().state.toLowerCase()}</span>
                <Show when={p().reviewDecision}>
                  <span class={["chip", p().reviewDecision === "APPROVED" ? "ok" : "warn"]}>
                    {p().reviewDecision.toLowerCase().replace(/_/g, " ")}
                  </span>
                </Show>
                <span class="spacer" />
                <button class="icon-btn small" aria-label="Refresh" onClick={() => void load()}>
                  <Icon name="refresh" size={15} />
                </button>
              </div>
              <Show when={p().checks.length}>
                <div class="pr-section">
                  <b class="small">Checks</b>
                  <For each={p().checks}>
                    {(c) => {
                      const failed = () => /FAILURE|ERROR|TIMED_OUT|CANCELLED/.test(c.conclusion);
                      const passed = () => c.conclusion === "SUCCESS" || c.conclusion === "NEUTRAL" || c.conclusion === "SKIPPED";
                      return (
                        <div class="pr-check small">
                          <span class={["dot", passed() ? "ok" : failed() ? "bad" : "running"]} />
                          <span class="grow">{c.name}</span>
                          <Show when={failed()}>
                            <button class="btn small" onClick={() => toAgent(`The pull request's check "${c.name}" fails${c.url ? ` (${c.url})` : ""}. Find out why (gh run view --log-failed helps) and fix it, then push.`)}>
                              Fix with agent
                            </button>
                          </Show>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
              <div class="pr-section">
                <b class="small">Comments</b>
                <For each={p().comments} fallback={<span class="small muted">No comments yet.</span>}>
                  {(c) => (
                    <div class="pr-comment">
                      <div class="small muted">
                        {c.author}
                        {c.path ? ` on ${c.path}${c.line ? `:${c.line}` : ""}` : ""}
                      </div>
                      <div class="pr-comment-body">{c.body}</div>
                      <button
                        class="btn small"
                        onClick={() =>
                          toAgent(`A reviewer commented on the pull request${c.path ? ` about \`${c.path}${c.line ? `:${c.line}` : ""}\`` : ""}:\n\n> ${c.body.replace(/\n/g, "\n> ")}\n\nAddress it, commit and push.`)
                        }
                      >
                        Send to agent
                      </button>
                    </div>
                  )}
                </For>
              </div>
            </>
          )}
        </Show>
      </Show>
    </div>
  );
}

// ---- history -----------------------------------------------------------------

function HistoryView(props: { sessionId: string }) {
  const [commits, setCommits] = createSignal<GitCommit[] | null>(null);
  const [open, setOpen] = createSignal<{ commit: GitCommit; diff: string } | null>(null);
  const load = async () => {
    try {
      setCommits(await api.gitLog(connection(), props.sessionId));
    } catch (e) {
      showError(e);
    }
  };
  onSettled(() => void load());
  const show = async (c: GitCommit) => {
    try {
      setOpen({ commit: c, diff: (await api.gitShow(connection(), props.sessionId, c.hash)).diff });
    } catch (e) {
      showError(e);
    }
  };
  const revert = async (c: GitCommit) => {
    if (!confirm(`Make a new commit that undoes “${c.subject}”?`)) return;
    try {
      const r = await api.gitRevert(connection(), props.sessionId, c.hash);
      if (!r.ok) showError(r.output);
      setOpen(null);
      await load();
    } catch (e) {
      showError(e);
    }
  };
  return (
    <Show
      when={open()}
      fallback={
        <div class="history">
          <For each={commits() ?? []} fallback={<div class="empty small">{commits() ? "No commits yet." : "Loading…"}</div>}>
            {(c) => (
              <button class="commit-row" onClick={() => void show(c)}>
                <span class="commit-subject">{c.subject}</span>
                <span class="small muted">
                  <code>{c.short}</code> · {c.author} · {new Date(c.date).toLocaleDateString()}
                  <For each={c.refs}>{(r) => <span class="chip">{r}</span>}</For>
                </span>
              </button>
            )}
          </For>
        </div>
      }
    >
      {(o) => (
        <div class="viewer">
          <div class="viewer-head">
            <button class="icon-btn" aria-label="Back to history" onClick={() => setOpen(null)}>
              <Icon name="chevron-left" size={20} />
            </button>
            <span class="viewer-path">{o().commit.subject}</span>
            <button class="btn small" onClick={() => void revert(o().commit)}>
              Revert
            </button>
          </div>
          <UnifiedDiff diff={o().diff} />
        </div>
      )}
    </Show>
  );
}

// ---- branches ----------------------------------------------------------------

function BranchesView(props: { sessionId: string; ownBranch: string | null }) {
  const [list, setList] = createSignal<GitBranch[] | null>(null);
  const [name, setName] = createSignal("");
  const [busy, setBusy] = createSignal<string | null>(null);
  const [output, setOutput] = createSignal<string | null>(null);
  const load = async () => {
    try {
      setList(await api.gitBranches(connection(), props.sessionId));
    } catch (e) {
      showError(e);
    }
  };
  onSettled(() => void load());
  const run = async (label: string, op: () => Promise<{ ok: boolean; output: string }>) => {
    setBusy(label);
    try {
      const r = await op();
      setOutput(r.ok ? r.output || "Done." : r.output || "Failed.");
      await load();
    } catch (e) {
      showError(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div class="branches">
      <div class="row wrap">
        <For each={[["pull", "Pull"], ["fetch", "Fetch"], ["stash", "Stash"], ["unstash", "Unstash"]] as const}>
          {([what, label]) => (
            <button class="btn small" disabled={!!busy()} onClick={() => void run(what, () => api.gitSync(connection(), props.sessionId, what))}>
              {busy() === what ? "…" : label}
            </button>
          )}
        </For>
      </div>
      <Show when={output()}>{(o) => <pre class="git-output" onClick={() => setOutput(null)}>{o()}</pre>}</Show>
      <Show when={props.ownBranch}>
        <p class="small muted">This session works on its own branch, {props.ownBranch}: finish it to bring its work into another branch.</p>
      </Show>
      <For each={list() ?? []}>
        {(b) => (
          <div class="branch-row">
            <Icon name="git-branch" size={14} />
            <span class="grow">
              <b>{b.name}</b>
              <Show when={b.current}> <span class="chip">current</span></Show>
              <Show when={b.worktree && !b.current}>
                {" "}
                <span class="chip" title={b.worktree ?? undefined}>{b.name.startsWith("mobivibe/") ? "a session" : "checked out elsewhere"}</span>
              </Show>
              <span class="small muted">
                {b.upstream ? ` ${b.upstream}` : ""}
                {b.ahead ? ` ↑${b.ahead}` : ""}
                {b.behind ? ` ↓${b.behind}` : ""}
              </span>
            </span>
            <Show when={!props.ownBranch && !b.current && !b.worktree}>
              <button class="btn small" disabled={!!busy()} onClick={() => void run("switch", () => api.gitSwitch(connection(), props.sessionId, b.name, false))}>
                Switch
              </button>
            </Show>
          </div>
        )}
      </For>
      <Show when={!props.ownBranch}>
        <form
          class="row"
          onSubmit={(e) => {
            e.preventDefault();
            const n = name().trim();
            if (n) void run("create", () => api.gitSwitch(connection(), props.sessionId, n, true)).then(() => setName(""));
          }}
        >
          <input class="grow" placeholder="New branch name" aria-label="New branch name" autocapitalize="off" spellcheck={false} value={name()} onInput={(e) => setName(e.currentTarget.value)} />
          <button class="btn" disabled={!name().trim() || !!busy()}>
            Create
          </button>
        </form>
      </Show>
    </div>
  );
}
