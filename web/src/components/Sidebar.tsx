import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import {
  disableNotifications,
  enableNotifications,
  notifyState,
  platformKind,
  type NotifyState,
} from "../lib/platform.ts";
import { api } from "../lib/api.ts";
import { activeSession, connection, disconnect, openSessionView, setDrawerOpen, showError, state } from "../lib/store.ts";
import { ago, basename } from "../lib/util.ts";
import type { SessionSummary } from "../../../shared/protocol.ts";
import { Icon } from "./Icon.tsx";

export function Sidebar(props: { onNew: () => void; onSettings: () => void }) {
  const [query, setQuery] = createSignal("");
  const matches = createMemo(() => {
    const q = query().trim().toLowerCase();
    return [...state.sessions]
      // Agent reviews are shown in the session they review.
      .filter((s) => !s.reviewOf)
      .filter((s) => !q || `${s.title ?? ""} ${s.cwd} ${s.harnessId}`.toLowerCase().includes(q))
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  });
  const open = createMemo(() => matches().filter((s) => s.live));
  const history = createMemo(() => matches().filter((s) => !s.live));

  const remove = async (s: SessionSummary) => {
    if (!confirm(`Delete “${s.title || basename(s.cwd)}” from your history? This can't be undone.`)) return;
    try {
      await api.deleteSession(connection(), s.sessionId);
    } catch (error) {
      showError(error);
    }
  };

  /** Close an open session: to history, or gone if nothing was asked in it. */
  const close = async (s: SessionSummary) => {
    if (s.running) return showError("The agent is working in this session. Stop it first.");
    try {
      const { deleted } = await api.closeSession(connection(), s.sessionId);
      if (deleted && activeSession() === s.sessionId) openSessionView(null);
    } catch (error) {
      showError(error);
    }
  };

  const row = (s: SessionSummary) => (
    <div class={["session-row", { active: activeSession() === s.sessionId }]}>
      <button class={["session", { closed: !s.live }]} onClick={() => openSessionView(s.sessionId)}>
        <div class="session-name">
          <Show when={s.running}>
            <span class="dot running" />
          </Show>
          <span class="session-title">{s.title || basename(s.workspace?.repo ?? s.cwd)}</span>
          <Show when={s.pendingPermissions > 0}>
            <span class="badge">{s.pendingPermissions}</span>
          </Show>
        </div>
        <div class="session-meta">
          {s.harnessId} · {basename(s.workspace?.repo ?? s.cwd)}
          <Show when={s.workspace && !s.workspace.finished}>
            {" "}· <Icon name="git-branch" size={11} /> {s.workspace!.branch.replace(/^mobivibe\//, "")}
          </Show>
          <Show when={s.updatedAt}>{(at) => <> · {ago(at())}</>}</Show>
        </div>
      </button>
      <Show
        when={!s.live}
        fallback={
          <button
            class="icon-btn small session-delete"
            aria-label={`Close ${s.title || basename(s.cwd)}`}
            title="Close (you can reopen it from history)"
            onClick={() => void close(s)}
          >
            <Icon name="x" size={15} />
          </button>
        }
      >
        <button class="icon-btn small session-delete" aria-label={`Delete ${s.title || basename(s.cwd)}`} title="Delete from history" onClick={() => void remove(s)}>
          <Icon name="trash" size={15} />
        </button>
      </Show>
    </div>
  );

  return (
    <aside class="sidebar">
      <header class="side-head">
        <div class="brand">
          MobiVibe <span class={["link", state.link]} title={state.link} />
        </div>
        <div class="side-head-actions">
          <button class="btn primary" onClick={() => props.onNew()}>
            <Icon name="plus" size={17} /> New
          </button>
          <button class="icon-btn drawer-close" aria-label="Close" onClick={() => setDrawerOpen(false)}>
            <Icon name="x" />
          </button>
        </div>
      </header>

      <Show when={state.sessions.length > 0}>
        <div class="session-search">
          <input
            type="search"
            placeholder="Search sessions"
            aria-label="Search sessions"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
        </div>
      </Show>

      <div class="session-list">
        <Show when={state.sessions.length > 0} fallback={<div class="empty small">No sessions yet. Start one with + New.</div>}>
          <Show when={open().length > 0}>
            <div class="list-label">Open</div>
            <For each={open()}>{(s) => row(s)}</For>
          </Show>
          <Show when={history().length > 0}>
            <div class="list-label">History</div>
            <For each={history()}>{(s) => row(s)}</For>
          </Show>
          <Show when={matches().length === 0}>
            <div class="empty small">Nothing matches “{query()}”.</div>
          </Show>
        </Show>
      </div>

      <NotificationsToggle />
      <footer class="side-foot">
        <button class="foot-btn" onClick={() => props.onSettings()}>
          <Icon name="settings" size={17} /> Settings
        </button>
        <button class="foot-btn" onClick={() => disconnect()}>
          <Icon name="log-out" size={17} /> Sign out
        </button>
      </footer>
    </aside>
  );
}

/** Opt in to notifications when an agent finishes or needs permission. */
function NotificationsToggle() {
  const [notify, setNotify] = createSignal<NotifyState | null>(null);
  onSettled(() => {
    void notifyState(connection()).then(setNotify, () => setNotify("unsupported"));
  });

  const toggle = async () => {
    try {
      setNotify(notify() === "on" ? await disableNotifications(connection()) : await enableNotifications(connection()));
    } catch (error) {
      showError(error);
    }
  };

  return (
    <Show when={platformKind !== "desktop" && notify() !== null}>
      <div class="notify-row">
        <span class="small">
          {notify() === "unsupported"
            ? "Notifications need HTTPS, and on iPhone the app added to the Home Screen"
            : notify() === "denied"
              ? "Notifications are blocked in your settings"
              : "Notify me when an agent is done or needs me"}
        </span>
        <Show when={notify() === "on" || notify() === "off"}>
          <button class={["switch", { on: notify() === "on" }]} role="switch" aria-checked={notify() === "on" ? "true" : "false"} onClick={() => void toggle()}>
            <span />
          </button>
        </Show>
      </div>
    </Show>
  );
}
