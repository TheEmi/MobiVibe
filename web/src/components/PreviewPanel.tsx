import { createSignal, For, onSettled, Show } from "solid-js";
import { api } from "../lib/api.ts";
import { platformKind } from "../lib/platform.ts";
import { connection, showError } from "../lib/store.ts";
import { Icon } from "./Icon.tsx";
import type { PreviewPort, PreviewPorts } from "../../../shared/protocol.ts";

/** Find the dev servers on the gateway's machine and show one, through the gateway's preview proxy. */
export function PreviewPanel(props: { sessionId: string; visible: boolean }) {
  const [info, setInfo] = createSignal<PreviewPorts | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [frame, setFrame] = createSignal<{ port: number; url: string; key: number } | null>(null);
  const [manual, setManual] = createSignal("");
  /** Whether the preview address answers: null = not checked yet. */
  const [reachable, setReachable] = createSignal<boolean | null>(null);
  let checked = "";

  const refresh = async () => {
    try {
      setInfo(await api.previewPorts(connection(), props.sessionId));
      setError(null);
      void check();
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

  /**
   * Where the preview proxy is: the address the gateway gives ("//host" = this page's scheme),
   * or the gateway's host on its preview port.
   */
  const origin = () => {
    const i = info();
    if (!i) return "";
    const base = connection().baseUrl || location.origin;
    if (i.previewUrl) return new URL(i.previewUrl, base).origin;
    const b = new URL(base);
    return `${b.protocol}//${b.hostname}:${i.previewPort}`;
  };

  /** A preview address that doesn't answer shows as a blank frame: check first, and say why. */
  const check = async () => {
    const at = origin();
    if (!at || at === checked) return;
    checked = at;
    setReachable(null);
    try {
      const res = await fetch(`${at}/__mobivibe/ping`, { signal: AbortSignal.timeout(5000), cache: "no-store" });
      setReachable(res.status === 204);
    } catch {
      setReachable(false);
    }
  };
  const previewHost = () => {
    try {
      return new URL(origin()).host;
    } catch {
      return "";
    }
  };
  const appHost = () => new URL(connection().baseUrl || location.origin).hostname;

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
              <button class="icon-btn small" aria-label="Refresh" onClick={() => { checked = ""; void refresh(); }}>
                <Icon name="refresh" size={16} />
              </button>
            </div>
            <Show when={error()}>{(e) => <div class="notice error">{e()}</div>}</Show>
            <Show when={reachable() === false}>
              <div class="notice warning">
                <b>Previews can't be reached at {previewHost()}.</b> They need their own address, so a previewed app can't
                read MobiVibe's login.{" "}
                <Show
                  when={info()?.previewUrl?.startsWith("//")}
                  fallback={<>Make port {info()?.previewPort} of the server reachable (or set up Tailscale in Settings).</>}
                >
                  Add <code>{previewHost()}</code> as a second domain of this app, on the same port as{" "}
                  <code>{appHost()}</code>, with its DNS pointing at the server the same way as the app's own name.
                </Show>
              </div>
            </Show>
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
                  <p class="small muted preview-hint">Previews open at {previewHost() || `port ${i().previewPort}`}.</p>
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
                <Icon name="chevron-left" size={20} />
              </button>
              <span class="preview-addr">:{f().port}</span>
              <button class="icon-btn" aria-label="Reload" onClick={reload}>
                <Icon name="refresh" size={17} />
              </button>
              <button class="icon-btn" aria-label="Open in a new tab" onClick={() => void openOutside()}>
                <Icon name="external-link" size={17} />
              </button>
            </div>
            {/* A new key each load: the frame restarts rather than keeping a stale page. */}
            <For each={[f().key]}>
              {() => <iframe
                  class="preview-frame"
                  src={f().url}
                  title={`Preview of port ${f().port}`}
                  allow="fullscreen"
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
