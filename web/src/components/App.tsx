import { createSignal, Show } from "solid-js";
import { activeSession, state } from "../lib/store.ts";
import { Session } from "./Session.tsx";
import { Connect } from "./Connect.tsx";
import { NewSession } from "./NewSession.tsx";
import { Sidebar } from "./Sidebar.tsx";

export function App() {
  const [creating, setCreating] = createSignal(false);

  return (
    <>
      <Show when={state.conn} fallback={<Connect />}>
        <div class={["layout", { "in-session": activeSession() !== null }]}>
          <Sidebar onNew={() => setCreating(true)} />
          <main class="main">
            <Show
              when={activeSession()}
              fallback={
                <div class="empty center">
                  <div>
                    <p>Pick a session, or start a new one.</p>
                    <button class="btn primary" onClick={() => setCreating(true)}>
                      + New session
                    </button>
                  </div>
                </div>
              }
            >
              {(id) => <Session sessionId={id()} />}
            </Show>
          </main>
        </div>
        <Show when={creating()}>
          <NewSession onClose={() => setCreating(false)} />
        </Show>
      </Show>
      <Show when={state.toast}>{(text) => <div class="toast">{text()}</div>}</Show>
    </>
  );
}
