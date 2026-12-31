import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import {
  disableNotifications,
  enableNotifications,
  notifyState,
  platformKind,
  type NotifyState,
} from "../lib/platform.ts";
import { activeSession, connection, disconnect, openSessionView, showError, state } from "../lib/store.ts";
import { basename } from "../lib/util.ts";

export function Sidebar(props: { onNew: () => void }) {
  const sessions = createMemo(() =>
    [...state.sessions].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")),
  );

  return (
    <aside class="sidebar">
      <header class="side-head">
        <div class="brand">
          MobiVibe <span class={["link", state.link]} title={state.link} />
        </div>
        <button class="btn primary" onClick={() => props.onNew()}>
          + New
        </button>
      </header>

      <div class="session-list">
        <Show when={sessions().length > 0} fallback={<div class="empty small">No open sessions yet.</div>}>
          <For each={sessions()}>
            {(s) => (
              <button
                class={["session", { active: activeSession() === s.sessionId, closed: !s.live }]}
                onClick={() => openSessionView(s.sessionId)}
              >
                <div class="session-name">
                  <Show when={s.running}>
                    <span class="dot running" />
                  </Show>
                  {s.title || basename(s.cwd)}
                  <Show when={s.pendingPermissions > 0}>
                    <span class="badge">{s.pendingPermissions}</span>
                  </Show>
                </div>
                <div class="session-meta">
                  {s.harnessId} · {s.cwd}
                </div>
              </button>
            )}
          </For>
        </Show>
      </div>

      <NotificationsToggle />
      <footer class="side-foot">
        <span class="small muted">
          {state.harnesses.filter((h) => h.available).map((h) => h.name).join(" · ") || "no harnesses found"}
        </span>
        <button class="link-btn" onClick={() => disconnect()}>
          Sign out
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
