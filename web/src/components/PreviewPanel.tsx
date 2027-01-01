import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { api } from "../lib/api.ts";
import { platformKind } from "../lib/platform.ts";
import { connection, showError } from "../lib/store.ts";
import { Icon } from "./Icon.tsx";
import type { PreviewPort, PreviewPorts, PreviewShare } from "../../../shared/protocol.ts";

const SHARE_TIMES = [
  { label: "1 hour", hours: 1 },
  { label: "1 day", hours: 24 },
  { label: "7 days", hours: 24 * 7 },
];

/**
 * The port this browser's preview login points at. Every preview shares one address and one login
 * cookie, so opening a preview in another tab switches it: a frame that shows up again logs back
 * in to its own port when it isn't the current one.
 */
const LOGIN_KEY = "mobivibe.previewPort";
const loggedInPort = () => Number(localStorage.getItem(LOGIN_KEY) ?? 0) || null;
const setLoggedInPort = (port: number) => localStorage.setItem(LOGIN_KEY, String(port));

/** Find the dev servers on the gateway's machine and show one, through the gateway's preview proxy. */
export function PreviewPanel(props: { sessionId: string; visible: boolean }) {
  const [info, setInfo] = createSignal<PreviewPorts | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [frame, setFrame] = createSignal<{ port: number; url: string; key: number } | null>(null);
  const [manual, setManual] = createSignal("");
  /** Whether the preview address answers: null = not checked yet. */
  const [reachable, setReachable] = createSignal<boolean | null>(null);
  const [shares, setShares] = createSignal<PreviewShare[]>([]);
  /** The port the share sheet is open for. */
  const [sharing, setSharing] = createSignal<number | null>(null);
  let checked = "";

  const refresh = async () => {
    try {
      setInfo(await api.previewPorts(connection(), props.sessionId));
      setShares(await api.previewShares(connection()));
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
      if (platformKind === "web") {
        setLoggedInPort(port);
        setFrame({ port, url, key: Date.now() });
      } else window.open(url, "_blank", "noopener");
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

  const shareUrl = (s: PreviewShare) => origin() + s.path;

  const revoke = async (id: string) => {
    try {
      setShares(await api.previewRevoke(connection(), id));
    } catch (e) {
      showError(e);
    }
  };

  const portRow = (p: PreviewPort) => (
    <div class={["port-row", { mine: p.inSession }]}>
      <button class="port-open" onClick={() => void open(p.port)}>
        <span class="port-num">:{p.port}</span>
        <span class="port-what">
          <b>{p.command || "unknown"}</b>
          <span class="small muted">{p.args}</span>
        </span>
      </button>
      <button class="icon-btn" aria-label={`Share port ${p.port}`} onClick={() => setSharing(p.port)}>
        <Icon name="share" size={18} />
      </button>
    </div>
  );

  /** Log the frame back in to its port (another preview switched the login), or just reload it. */
  const reload = async () => {
    const f = frame();
    if (!f) return;
    if (loggedInPort() !== f.port) {
      try {
        const url = await link(f.port);
        setLoggedInPort(f.port);
        setFrame({ ...f, url, key: Date.now() });
      } catch (e) {
        showError(e);
      }
      return;
    }
    setFrame({ ...f, url: `${origin()}/`, key: Date.now() });
  };
  createEffect(
    () => props.visible,
    (visible) => {
      const f = frame();
      if (visible && f && loggedInPort() !== f.port) void reload();
    },
    { defer: true },
  );
  // Back to this tab after another one opened a different preview.
  onSettled(() => {
    const back = () => {
      const f = frame();
      if (document.visibilityState === "visible" && props.visible && f && loggedInPort() !== f.port) void reload();
    };
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  });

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
                  <Show when={shares().length > 0}>
                    <div class="share-list">
                      <div class="preview-head">
                        <span>Share links</span>
                      </div>
                      <For each={shares()}>
                        {(s) => (
                          <div class="share-row">
                            <Icon name="link" size={16} />
                            <span class="grow">
                              <b class="port-num">:{s.port}</b>{" "}
                              <span class="small muted">ends {until(s.expiresAt)}</span>
                            </span>
                            <CopyButton text={shareUrl(s)} />
                            <button class="btn small" onClick={() => void revoke(s.id)}>
                              Turn off
                            </button>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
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
              <button class="icon-btn" aria-label="Share" onClick={() => setSharing(f().port)}>
                <Icon name="share" size={17} />
              </button>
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
      <Show when={sharing()}>
        {(port) => (
          <ShareSheet
            port={port()}
            previewHost={previewHost()}
            urlOf={shareUrl}
            onShared={(s) => setShares((list) => [...list, s])}
            onClose={() => setSharing(null)}
          />
        )}
      </Show>
    </div>
  );
}

/** Make a link anyone can use to see one port for a while. */
function ShareSheet(props: {
  port: number;
  previewHost: string;
  urlOf: (s: PreviewShare) => string;
  onShared: (s: PreviewShare) => void;
  onClose: () => void;
}) {
  const [made, setMade] = createSignal<PreviewShare | null>(null);
  const [busy, setBusy] = createSignal(false);

  const make = async (hours: number) => {
    setBusy(true);
    try {
      const share = await api.previewShare(connection(), props.port, hours);
      setMade(share);
      props.onShared(share);
    } catch (e) {
      showError(e);
    } finally {
      setBusy(false);
    }
  };

  const sendOn = async (url: string) => {
    try {
      await navigator.share({ title: `Preview of port ${props.port}`, url });
    } catch {
      /* cancelled */
    }
  };

  return (
    <div class="modal-bg" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="modal share-sheet" role="dialog" aria-label={`Share port ${props.port}`}>
        <header class="modal-head">
          <h2>Share port {props.port}</h2>
          <button class="icon-btn" aria-label="Close" onClick={props.onClose}>
            <Icon name="x" size={20} />
          </button>
        </header>
        <Show
          when={made()}
          fallback={
            <>
              <p class="small muted">
                Anyone with the link sees this port, and nothing else of MobiVibe, until the link ends or you turn it off.
                A dev server can also serve your project's source files, so share it with people you trust.
              </p>
              <Show when={props.previewHost.endsWith(".ts.net") || /:\d+$/.test(props.previewHost)}>
                <div class="notice small">
                  Previews are at {props.previewHost}: only people who can reach that address can open the link.
                </div>
              </Show>
              <span class="small">Link works for:</span>
              <div class="row wrap">
                <For each={SHARE_TIMES}>
                  {(t) => (
                    <button class="btn" disabled={busy()} onClick={() => void make(t.hours)}>
                      {t.label}
                    </button>
                  )}
                </For>
              </div>
            </>
          }
        >
          {(s) => (
            <>
              <p class="small">Link for port {props.port}, working until {new Date(s().expiresAt).toLocaleString()}:</p>
              <input class="share-url" readonly value={props.urlOf(s())} onFocus={(e) => e.currentTarget.select()} />
              <div class="row wrap">
                <CopyButton text={props.urlOf(s())} label="Copy link" primary />
                <Show when={typeof navigator.share === "function"}>
                  <button class="btn" onClick={() => void sendOn(props.urlOf(s()))}>
                    <Icon name="share" size={16} /> Send…
                  </button>
                </Show>
              </div>
              <p class="small muted">Turn it off any time under Share links in the Preview tab.</p>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}

function CopyButton(props: { text: string; label?: string; primary?: boolean }) {
  const [done, setDone] = createSignal(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.text);
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    } catch {
      prompt("Copy this link:", props.text);
    }
  };
  return (
    <button class={["btn", { small: !props.label, primary: props.primary }]} aria-label="Copy link" onClick={() => void copy()}>
      <Icon name={done() ? "check" : "copy"} size={16} />
      {props.label ? ` ${done() ? "Copied" : props.label}` : ""}
    </button>
  );
}

/** "in 3 h", "in 2 days" */
function until(iso: string): string {
  const mins = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60_000));
  if (mins < 60) return `in ${mins} min`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} days`;
}
