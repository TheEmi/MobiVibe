import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { api } from "../lib/api.ts";
import type { ApprovalPolicy, SessionMode } from "../../../shared/protocol.ts";
import { connection, openSessionView, showError, state } from "../lib/store.ts";
import type { DirListing, SessionSummary } from "../../../shared/protocol.ts";
import { Icon } from "./Icon.tsx";

export function NewSession(props: { onClose: () => void }) {
  const available = createMemo(() => state.harnesses.filter((h) => h.available));
  const [harnessId, setHarnessId] = createSignal(() => available()[0]?.id ?? "");
  // The last choice is the default next time.
  const [approvals, setApprovals] = createSignal<ApprovalPolicy>(
    (localStorage.getItem("mobivibe.approvals") as ApprovalPolicy | null) ?? "ask",
  );
  const [listing, setListing] = createSignal<DirListing | null>(null);
  /** Own branch (worktree) or the folder itself; null until the settings' default arrives. */
  const [mode, setMode] = createSignal<SessionMode | null>(null);
  const [includeChanges, setIncludeChanges] = createSignal(false);
  const [saved, setSaved] = createSignal<SessionSummary[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [filter, setFilter] = createSignal("");
  /** The new folder's name while it's being typed; null = not making one. */
  const [newDir, setNewDir] = createSignal<string | null>(null);

  async function makeDir(e: SubmitEvent) {
    e.preventDefault();
    const parent = listing()?.path;
    const name = newDir()?.trim();
    if (!parent || !name) return;
    try {
      const next = await api.makeDir(connection(), parent, name);
      setListing(next);
      setFilter("");
      setNewDir(null);
      setSaved([]);
    } catch (error) {
      showError(error);
    }
  }

  const visibleDirs = createMemo(() => {
    const q = filter().toLowerCase();
    return (listing()?.dirs ?? []).filter((d) => d.toLowerCase().includes(q));
  });

  async function loadSaved(harness: string, cwd: string) {
    setSaved([]);
    if (!harness || !state.harnesses.find((h) => h.id === harness)?.canList) return;
    try {
      const list = await api.savedSessions(connection(), harness, cwd);
      // Only show the answer if the user is still looking at the same folder.
      if (listing()?.path === cwd && harnessId() === harness) setSaved(list.filter((s) => s.cwd === cwd));
    } catch {
      // Listing saved sessions is optional; starting a new one still works.
    }
  }

  async function go(path?: string) {
    try {
      const next = await api.dirs(connection(), path);
      setListing(next);
      setFilter("");
      void loadSaved(harnessId(), next.path);
    } catch (error) {
      showError(error);
    }
  }

  onSettled(() => {
    void go();
    void api.settings(connection()).then((s) => setMode((m) => m ?? s.sessionMode), () => setMode((m) => m ?? "worktree"));
  });

  async function start() {
    const cwd = listing()?.path;
    if (!cwd || !harnessId()) return;
    setBusy(true);
    try {
      localStorage.setItem("mobivibe.approvals", approvals());
      const inRepo = !!listing()?.repo && !listing()?.repo?.empty;
      const session = await api.createSession(connection(), {
        harnessId: harnessId(),
        cwd,
        approvals: approvals(),
        mode: inRepo ? (mode() ?? "worktree") : "inplace",
        includeChanges: inRepo && mode() === "worktree" && includeChanges(),
      });
      props.onClose();
      openSessionView(session.sessionId);
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  }

  async function resume(s: SessionSummary) {
    setBusy(true);
    try {
      await api.openSession(connection(), { harnessId: s.harnessId, sessionId: s.sessionId, cwd: s.cwd });
      props.onClose();
      openSessionView(s.sessionId);
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="modal-bg" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="modal">
        <header class="modal-head">
          <h2>New session</h2>
          <button class="icon-btn" aria-label="Close" onClick={() => props.onClose()}>
            <Icon name="x" />
          </button>
        </header>

        <label class="field">
          <span>Harness</span>
          <select
            value={harnessId()}
            onChange={(e) => {
              setHarnessId(e.currentTarget.value);
              const cwd = listing()?.path;
              if (cwd) void loadSaved(e.currentTarget.value, cwd);
            }}
          >
            <For each={available()}>{(h) => <option value={h.id}>{h.name}</option>}</For>
          </select>
        </label>

        <label class="field">
          <span>Approvals</span>
          <select value={approvals()} onChange={(e) => setApprovals(e.currentTarget.value as ApprovalPolicy)}>
            <option value="ask">Ask me every time</option>
            <option value="edits">Allow reading and editing files in this folder</option>
            <option value="all">Allow everything</option>
          </select>
        </label>

        <div class="field">
          <span>Project folder</span>
          <div class="picker">
            <div class="picker-path">
              <button class="icon-btn" disabled={!listing()?.parent} onClick={() => go(listing()?.parent ?? undefined)} aria-label="Parent folder">
                <Icon name="arrow-up" size={16} />
              </button>
              <code>
                <bdi dir="ltr">{listing()?.path ?? "…"}</bdi>
              </code>
              <Show when={listing()?.isGitRepo}>
                <span class="chip">git</span>
              </Show>
              <button class="icon-btn" aria-label="New folder" title="New folder" onClick={() => setNewDir((v) => (v === null ? "" : null))}>
                <Icon name="folder-plus" size={17} />
              </button>
            </div>
            <Show when={newDir() !== null}>
              <form class="picker-new" onSubmit={(e) => void makeDir(e)}>
                <input
                  ref={(el) => queueMicrotask(() => el.focus())}
                  placeholder="New folder name"
                  aria-label="New folder name"
                  autocapitalize="off"
                  spellcheck={false}
                  value={newDir() ?? ""}
                  onInput={(e) => setNewDir(e.currentTarget.value)}
                  onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setNewDir(null))}
                />
                <button class="btn primary" disabled={!newDir()?.trim()}>
                  Create
                </button>
              </form>
            </Show>
            <input
              class="picker-filter"
              placeholder="Filter folders"
              value={filter()}
              onInput={(e) => setFilter(e.currentTarget.value)}
            />
            <div class="picker-list">
              <For each={visibleDirs()} fallback={<div class="empty small">No subfolders</div>}>
                {(dir) => (
                  <button class="picker-item" onClick={() => go(`${listing()!.path.replace(/\/$/, "")}/${dir}`)}>
                    <Icon name="folder" size={16} class="muted" /> {dir}
                  </button>
                )}
              </For>
            </div>
          </div>
        </div>

        <Show when={listing()?.repo?.empty}>
          <p class="small muted">
            This repository has no commits yet, so the agent works right in this folder. Sessions get their own branch once
            there's a first commit.
          </p>
        </Show>
        <Show when={listing()?.repo && !listing()!.repo!.empty ? listing()!.repo : null}>
          {(repo) => (
            <div class="field">
              <span>Where the agent works</span>
              <select aria-label="Where the agent works" value={mode() ?? "worktree"} onChange={(e) => setMode(e.currentTarget.value as SessionMode)}>
                <option value="worktree">On its own branch (your folder isn't touched)</option>
                <option value="inplace">Right in this folder</option>
              </select>
              <Show when={mode() !== "inplace" && repo().changes > 0}>
                <label class="check small">
                  <input type="checkbox" checked={includeChanges()} onChange={(e) => setIncludeChanges(e.currentTarget.checked)} />
                  Bring my uncommitted changes ({repo().changes} file{repo().changes === 1 ? "" : "s"})
                </label>
              </Show>
            </div>
          )}
        </Show>

        <button class="btn primary wide" disabled={busy() || !listing() || !harnessId()} onClick={start}>
          {busy() ? "Starting…" : `Start in ${listing()?.path.split("/").pop() || "/"}`}
        </button>

        <Show when={saved().length > 0}>
          <div class="field">
            <span>Or resume a session in this folder</span>
            <div class="saved-list">
              <For each={saved()}>
                {(s) => (
                  <button class="picker-item" disabled={busy()} onClick={() => resume(s)}>
                    <div>{s.title || s.sessionId.slice(0, 8)}</div>
                    <div class="small muted">{s.updatedAt ? new Date(s.updatedAt).toLocaleString() : ""}</div>
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>
      </div>
    </div>
  );
}
