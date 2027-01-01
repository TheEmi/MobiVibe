import { createSignal, For, onSettled, Show } from "solid-js";
import { api } from "../lib/api.ts";
import { platformKind } from "../lib/platform.ts";
import { connection, showError } from "../lib/store.ts";
import type { PreviewPort, PreviewPorts } from "../../../shared/protocol.ts";

/** Find the dev servers on the gateway's machine and show one, through the gateway's preview proxy. */
export function PreviewPanel(props: { sessionId: string; visible: boolean }) {
  const [info, setInfo] = createSignal<PreviewPorts | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [frame, setFrame] = createSignal<{ port: number; url: string; key: number } | null>(null);
  const [manual, setManual] = createSignal("");

  const refresh = async () => {
    try {
      setInfo(await api.previewPorts(connection(), props.sessionId));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  onSettled(() => {
    void refresh();
    // New servers show up by themselves while you look at the list.
    const timer = setInterval(() => {
      if (props.visible && !frame()) void refresh();
    }, 5000);
    return () => clearInterval(timer);
  });

  /** Where the preview proxy is: the gateway's host on its preview port, unless configured. */
  const origin = () => {
    const i = info();
    if (!i) return "";
    if (i.previewUrl) return i.previewUrl.replace(/\/$/, "");
    const base = new URL(connection().baseUrl || location.origin);
    return `${base.protocol}//${base.hostname}:${i.previewPort}`;
  };

  const link = async (port: number) => origin() + (await api.previewOpen(connection(), port)).path;

  const open = async (port: number) => {
    try {
      const url = await link(port);
      // In a browser the preview sits in a frame. The desktop and phone apps load the client from
      // their own origin, where the preview's login cookie would be a third-party one, so they
      // open it in its own window instead.
      if (platformKind === "web") setFrame({ port, url, key: Date.now() });
      else window.open(url, "_blank");
    } catch (e) {
      showError(e);
    }
  };

  const openOutside = async () => {
    const f = frame();
    if (!f) return;
    try {
      window.open(await link(f.port), "_blank", "noopener");
    } catch (e) {
      showError(e);
    }
  };

  const portRow = (p: PreviewPort) => (
    <button class={["port-row", { mine: p.inSession }]} onClick={() => void open(p.port)}>
      <span class="port-num">:{p.port}</span>
      <span class="port-what">
        <b>{p.command || "unknown"}</b>
        <span class="small muted">{p.args}</span>
      </span>
    </button>
  );

  const reload = () => setFrame((f) => f && { ...f, url: `${origin()}/`, key: Date.now() });

  return (
    <div class="panel preview">
      <Show
        when={frame()}
        fallback={
          <div class="preview-list">
            <div class="preview-head">
              <span>Servers on the gateway's machine</span>
              <button class="btn small" onClick={() => void refresh()}>
                ⟳
              </button>
            </div>
            <Show when={error()}>{(e) => <div class="notice error">{e()}</div>}</Show>
            <Show when={info()} fallback={<Show when={!error()}><div class="empty small">Looking…</div></Show>}>
              {(i) => (
                <>
                  <For
                    each={i().ports.filter((p) => p.inSession)}
                    fallback={
                      <div class="empty small">
                        No dev server running in this folder. Ask the agent to start one (for example “run the dev server”), or
                        start it in the Terminal tab.
                      </div>
                    }
                  >
                    {(p) => portRow(p)}
                  </For>
                  <Show when={i().ports.some((p) => !p.inSession)}>
                    <details class="other-ports">
                      <summary>Other servers on this machine ({i().ports.filter((p) => !p.inSession).length})</summary>
                      <For each={i().ports.filter((p) => !p.inSession)}>{(p) => portRow(p)}</For>
                    </details>
                  </Show>
                  <form
                    class="port-manual"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const port = Number(manual());
                      if (port) void open(port);
                    }}
                  >
                    <input
                      inputmode="numeric"
                      placeholder="Other port, e.g. 3000"
                      value={manual()}
                      onInput={(e) => setManual(e.currentTarget.value.replace(/\D/g, ""))}
                    />
                    <button class="btn" disabled={!manual()}>
                      Open
                    </button>
                  </form>
                  <p class="small muted preview-hint">
                    Previews come through port {i().previewPort} of the gateway.
                    <Show when={new URL(connection().baseUrl || location.origin).protocol === "https:" && !i().previewUrl}>
                      {" "}With Tailscale, serve it too: <code>tailscale serve --bg --https={i().previewPort} http://127.0.0.1:{i().previewPort}</code>
                    </Show>
                  </p>
                </>
              )}
            </Show>
          </div>
        }
      >
        {(f) => (
          <div class="preview-view">
            <div class="preview-bar">
              <button class="icon-btn" aria-label="All servers" onClick={() => setFrame(null)}>
                ‹
              </button>
              <span class="preview-addr">:{f().port}</span>
              <button class="icon-btn" aria-label="Reload" onClick={reload}>
                ⟳
              </button>
              <button class="icon-btn" aria-label="Open in a new tab" onClick={() => void openOutside()}>
                ↗
              </button>
            </div>
            {/* A new key each load: the frame restarts rather than keeping a stale page. */}
            <For each={[f().key]}>
              {() => <iframe
                  class="preview-frame"
                  src={f().url}
                  title={`Preview of port ${f().port}`}
                  allow="clipboard-write; fullscreen"
                  // The previewed app is code the agent wrote: it may not navigate MobiVibe itself away.
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"
                />}
            </For>
          </div>
        )}
      </Show>
    </div>
  );
}
