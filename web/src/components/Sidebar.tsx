import { createMemo, For, Show } from "solid-js";
import { activeSession, disconnect, openSessionView, state } from "../lib/store.ts";
import { basename } from "./Chat.tsx";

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
