import { createSignal, Show } from "solid-js";
import { activeSession, drawerOpen, setDrawerOpen, state } from "../lib/store.ts";
import { Icon } from "./Icon.tsx";
import { Session } from "./Session.tsx";
import { Connect } from "./Connect.tsx";
import { NewSession } from "./NewSession.tsx";
import { Settings } from "./Settings.tsx";
import { Sidebar } from "./Sidebar.tsx";

export function App() {
  const [creating, setCreating] = createSignal(false);
  const [settings, setSettings] = createSignal(false);
  const startNew = () => {
    setDrawerOpen(false);
    setCreating(true);
  };

  return (
    <>
      <Show when={state.conn} fallback={<Connect />}>
        <div class={["layout", { "drawer-open": drawerOpen() }]}>
          <Sidebar
            onNew={startNew}
            onSettings={() => {
              setDrawerOpen(false);
              setSettings(true);
            }}
          />
          <div class="drawer-bg" onClick={() => setDrawerOpen(false)} />
          <main class="main">
            {/* Keyed: each session gets its own view, so tabs, terminal and preview don't carry over to the next. */}
            <Show
              when={activeSession()}
              keyed
              fallback={
                <div class="home">
                  <header class="chat-head">
                    <button class="icon-btn menu-btn" aria-label="Sessions" onClick={() => setDrawerOpen(true)}>
                      <Icon name="menu" size={20} />
                    </button>
                    <div class="chat-title">
                      <div class="chat-name">MobiVibe</div>
                    </div>
                  </header>
                  <div class="empty center">
                    <div>
                      <p>Pick a session, or start a new one.</p>
                      <div class="home-actions">
                        <button class="btn menu-btn" onClick={() => setDrawerOpen(true)}>
                          <Icon name="menu" size={17} /> Sessions
                        </button>
                        <button class="btn primary" onClick={startNew}>
                          <Icon name="plus" size={17} /> New session
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              }
            >
              {(id) => <Session sessionId={id} />}
            </Show>
          </main>
        </div>
        <Show when={creating()}>
          <NewSession onClose={() => setCreating(false)} />
        </Show>
        <Show when={settings()}>
          <Settings onClose={() => setSettings(false)} />
        </Show>
      </Show>
      <Show when={state.toast}>{(text) => <div class="toast">{text()}</div>}</Show>
    </>
  );
}
