import { createMemo, createSignal, For, lazy, onSettled, Show } from "solid-js";
import { api } from "../lib/api.ts";
import { connection, refreshHarnesses, showError, state, terminal } from "../lib/store.ts";
import { ago } from "../lib/util.ts";
import { LOGIN_TERMINAL, type HarnessInfo, type SecretInfo } from "../../../shared/protocol.ts";

const TerminalPanel = lazy(() => import("./TerminalPanel.tsx"));

/** Names people usually need; any other name works too. */
const COMMON = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "GH_TOKEN",
];

/** App-wide settings: keys for the agents, and signing in to a model provider. */
export function Settings(props: { onClose: () => void }) {
  const [secrets, setSecrets] = createSignal<SecretInfo[] | null>(null);
  const [name, setName] = createSignal("");
  const [value, setValue] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  // After a change, agents that still have open sessions run with the old keys.
  const [changed, setChanged] = createSignal(false);
  const [login, setLogin] = createSignal<HarnessInfo | null>(null);

  const stale = createMemo(() => (changed() ? state.harnesses.filter((h) => h.running && h.liveSessions > 0) : []));
  const loginable = createMemo(() => state.harnesses.filter((h) => h.canLogin));

  onSettled(() => {
    void api.secrets(connection()).then(setSecrets, showError);
  });

  const afterChange = async (list: SecretInfo[]) => {
    setSecrets(list);
    setChanged(true);
    await refreshHarnesses();
  };

  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await afterChange(await api.setSecret(connection(), name().trim(), value()));
      setName("");
      setValue("");
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (s: SecretInfo) => {
    if (!confirm(`Remove ${s.name}? Agents started after this won't have it.`)) return;
    try {
      await afterChange(await api.deleteSecret(connection(), s.name));
    } catch (error) {
      showError(error);
    }
  };

  const restart = async (h: HarnessInfo) => {
    const n = h.liveSessions;
    if (!confirm(`Restart ${h.name}? Its ${n} open session${n === 1 ? "" : "s"} will close; you can reopen them.`)) return;
    try {
      await api.restartHarness(connection(), h.id);
      await refreshHarnesses();
    } catch (error) {
      showError(error);
    }
  };

  return (
    <div class="modal-bg" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="modal settings" role="dialog" aria-label="Settings">
        <div class="modal-head">
          <h2>Settings</h2>
          <button class="icon-btn" aria-label="Close" onClick={() => props.onClose()}>
            ✕
          </button>
        </div>

        <section>
          <h3>Agent keys</h3>
          <p class="small muted">
            API keys and tokens for the agents, given to them as environment variables. They're kept on the server and
            never shown again here.
          </p>
          <Show when={secrets()} fallback={<div class="small muted">Loading…</div>}>
            {(list) => (
              <Show when={list().length > 0} fallback={<div class="empty small">No keys yet.</div>}>
                <div class="secret-list">
                  <For each={list()}>
                    {(s) => (
                      <div class="secret-row">
                        <code>{s.name}</code>
                        <span class="small muted">
                          {s.hint ?? "set"} · {ago(s.updatedAt)}
                        </span>
                        <button class="icon-btn small" aria-label={`Remove ${s.name}`} onClick={() => void remove(s)}>
                          ✕
                        </button>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            )}
          </Show>
          <form class="secret-form" onSubmit={(e) => void save(e)}>
            <input
              placeholder="Name, e.g. ANTHROPIC_API_KEY"
              aria-label="Name"
              list="secret-names"
              autocapitalize="characters"
              autocomplete="off"
              spellcheck={false}
              value={name()}
              onInput={(e) => setName(e.currentTarget.value.toUpperCase())}
            />
            <datalist id="secret-names">
              <For each={COMMON}>{(n) => <option value={n} />}</For>
            </datalist>
            <input
              type="password"
              placeholder="Value"
              aria-label="Value"
              autocomplete="off"
              value={value()}
              onInput={(e) => setValue(e.currentTarget.value)}
            />
            <button class="btn primary" disabled={busy() || !name().trim() || !value()}>
              Save
            </button>
          </form>
          <For each={stale()}>
            {(h) => (
              <div class="notice small">
                {h.name} has {h.liveSessions} open session{h.liveSessions === 1 ? "" : "s"} and still uses the old keys.{" "}
                <button class="btn small" onClick={() => void restart(h)}>
                  Restart {h.name}
                </button>
              </div>
            )}
          </For>
        </section>

        <Show when={loginable().length > 0}>
          <section>
            <h3>Sign in</h3>
            <p class="small muted">
              Use a subscription (Claude Pro/Max, ChatGPT, Copilot…) instead of an API key. The login stays on the server.
            </p>
            <Show
              when={login()}
              fallback={
                <div class="row wrap">
                  <For each={loginable()}>
                    {(h) => (
                      <button class="btn" onClick={() => setLogin(h)}>
                        Sign in to {h.name}
                      </button>
                    )}
                  </For>
                </div>
              }
            >
              {(h) => <LoginPanel harness={h()} onClose={() => setLogin(null)} />}
            </Show>
          </section>
        </Show>
      </div>
    </div>
  );
}

/**
 * The harness's sign-in command in a terminal, with the two steps a phone makes awkward done
 * for it: opening the sign-in page, and pasting back where the browser ended up.
 */
function LoginPanel(props: { harness: HarnessInfo; onClose: () => void }) {
  const id = LOGIN_TERMINAL + props.harness.id;
  const [url, setUrl] = createSignal<string | null>(null);
  const [asking, setAsking] = createSignal(false);
  const [answer, setAnswer] = createSignal("");
  // omp asks "Select a provider" with a long numbered list: offered as buttons instead.
  const [providers, setProviders] = createSignal<{ n: string; name: string }[]>([]);
  const [choosing, setChoosing] = createSignal(false);
  const [search, setSearch] = createSignal("");
  const matching = createMemo(() => {
    const q = search().trim().toLowerCase();
    return providers().filter((p) => !q || p.name.toLowerCase().includes(q));
  });
  let output = "";

  const onOutput = (data: string) => {
    // eslint-disable-next-line no-control-regex
    output = (output + data.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")).slice(-20_000);
    // The sign-in page: the last https link that isn't this server's own localhost.
    const links = [...output.matchAll(/https:\/\/[^\s"'<>]+/g)].map((m) => m[0]).filter((u) => !/\/\/(localhost|127\.)/.test(u));
    setUrl(links.at(-1) ?? null);
    const tail = output.slice(-400);
    setAsking(/paste[^\n]*:\s*$/i.test(tail));
    const list = output.lastIndexOf("Select a provider");
    if (list >= 0) {
      const found = new Map<string, string>();
      for (const m of output.slice(list).matchAll(/^\s*(\d+)\.\s+(.+?)\s*$/gm)) found.set(m[1]!, m[2]!);
      setProviders([...found].map(([n, name]) => ({ n, name })));
    }
    setChoosing(/(enter number|select)[^\n]*:\s*$/i.test(tail) && list >= 0);
  };

  const choose = (n: string) => {
    terminal.input(id, n + "\r");
    setChoosing(false);
    setSearch("");
  };

  const send = (e: SubmitEvent) => {
    e.preventDefault();
    terminal.input(id, answer().trim() + "\r");
    setAnswer("");
  };

  const close = () => {
    terminal.close(id);
    props.onClose();
    void refreshHarnesses();
  };

  return (
    <div class="login-panel">
      <div class="login-term">
        <TerminalPanel sessionId={id} visible={true} onOutput={onOutput} what="sign-in" />
      </div>
      <Show when={choosing() && providers().length > 0}>
        <div class="login-step">
          <span class="small">Which account do you want to use?</span>
          <input
            type="search"
            placeholder="Search, e.g. Claude, ChatGPT, Copilot"
            aria-label="Search providers"
            value={search()}
            onInput={(e) => setSearch(e.currentTarget.value)}
          />
          <div class="provider-list">
            <For each={matching()}>
              {(p) => (
                <button class="picker-item" onClick={() => choose(p.n)}>
                  {p.name}
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>
      <Show when={!choosing() && url()}>
        {(link) => (
          <div class="login-step">
            <span class="small">1. Sign in on the provider's page:</span>
            <a class="btn primary" href={link()} target="_blank" rel="noopener noreferrer">
              Open sign-in page
            </a>
          </div>
        )}
      </Show>
      <Show when={asking()}>
        <form class="login-step" onSubmit={send}>
          <span class="small">
            2. Paste the address your browser ended on (an error page there is fine), or the code it shows:
          </span>
          <div class="row">
            <input
              class="grow"
              placeholder="http://localhost:…/callback?code=… or the code"
              aria-label="Address or code"
              autocomplete="off"
              spellcheck={false}
              value={answer()}
              onInput={(e) => setAnswer(e.currentTarget.value)}
            />
            <button class="btn primary" disabled={!answer().trim()}>
              Send
            </button>
          </div>
        </form>
      </Show>
      <div class="row">
        <span class="small muted grow">Anything else it asks, answer in the terminal.</span>
        <button class="btn small" onClick={close}>
          Done
        </button>
      </div>
    </div>
  );
}
