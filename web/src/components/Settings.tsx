import { createMemo, createSignal, For, lazy, onSettled, Show } from "solid-js";
import { api } from "../lib/api.ts";
import { connection, refreshHarnesses, showError, state, terminal } from "../lib/store.ts";
import { ago } from "../lib/util.ts";
import {
  LOGIN_TERMINAL,
  type AppSettings,
  type GitAccounts,
  type HarnessInfo,
  type SecretInfo,
  type TailscaleStatus,
} from "../../../shared/protocol.ts";
import { Icon } from "./Icon.tsx";
import { AgentAccountsList } from "./Usage.tsx";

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
  const [tab, setTab] = createSignal<"agents" | "git" | "network">("agents");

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
            <Icon name="x" />
          </button>
        </div>

        <div class="settings-tabs" role="tablist">
          <For
            each={[
              { id: "agents", label: "Agents", icon: "key" },
              { id: "git", label: "Git", icon: "git-branch" },
              { id: "network", label: "Network", icon: "network" },
            ] as const}
          >
            {(t) => (
              <button role="tab" aria-selected={tab() === t.id ? "true" : "false"} class={{ active: tab() === t.id }} onClick={(e) => (setTab(t.id), e.currentTarget.closest(".modal")?.querySelector(".modal-body")?.scrollTo(0, 0))}>
                <Icon name={t.icon} size={16} /> {t.label}
              </button>
            )}
          </For>
        </div>
        <div class="modal-body">

        <Show when={tab() === "git"}>
          <SessionVersionsSetting />
          <GitSection />
        </Show>
        <Show when={tab() === "network"}>
          <TailscaleSection />
        </Show>

        <Show when={tab() === "agents"}>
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
                          <Icon name="x" size={15} />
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

        <AgentAccountsList />

        <BrowserToolsSetting />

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
        </Show>
        </div>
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

/** Tailscale on the server: sign in, then reach MobiVibe (and previews) on your tailnet with HTTPS. */
function TailscaleSection() {
  const [ts, setTs] = createSignal<TailscaleStatus | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [authKey, setAuthKey] = createSignal("");

  const load = async () => {
    try {
      setTs(await api.tailscale(connection()));
    } catch (error) {
      showError(error);
    }
  };

  onSettled(() => {
    void load();
    // While signing in, notice when the browser sign-in is done.
    const timer = setInterval(() => {
      const s = ts();
      if (s && s.state !== "Running" && s.authUrl) void load();
    }, 2500);
    return () => clearInterval(timer);
  });

  const act = async (fn: () => Promise<TailscaleStatus>) => {
    setBusy(true);
    try {
      setTs(await fn());
    } catch (error) {
      showError(error);
      void load();
    } finally {
      setBusy(false);
    }
  };

  const signIn = (e?: SubmitEvent) => {
    e?.preventDefault();
    const key = authKey().trim();
    setAuthKey("");
    void act(() => api.tailscaleUp(connection(), key || undefined));
  };

  return (
    <section>
      <h3>
        <Icon name="network" size={16} class="inline" /> Tailscale
      </h3>
      <p class="small muted">
        Reach MobiVibe from your devices over your private tailnet, with HTTPS and without opening ports.
      </p>
      <Show when={ts()} fallback={<div class="small muted">Checking…</div>}>
        {(s) => (
          <>
            <Show when={s().error}>{(e) => <div class="notice error">{e()}</div>}</Show>
            <Show
              when={s().installed}
              fallback={
                <div class="notice">
                  Tailscale isn't installed on the server. The Docker image includes it; elsewhere, install it from{" "}
                  <a href="https://tailscale.com/download" target="_blank" rel="noopener noreferrer">
                    tailscale.com/download
                  </a>
                  .
                </div>
              }
            >
              <Show
                when={s().state === "Running"}
                fallback={
                  <>
                    <Show
                      when={s().authUrl}
                      fallback={
                        <div class="row wrap">
                          <button class="btn primary" disabled={busy()} onClick={() => signIn()}>
                            {busy() ? "Starting…" : "Sign in to Tailscale"}
                          </button>
                        </div>
                      }
                    >
                      {(url) => (
                        <div class="login-step">
                          <span class="small">Approve this server in your Tailscale account:</span>
                          <a class="btn primary" href={url()} target="_blank" rel="noopener noreferrer">
                            <Icon name="external-link" size={16} /> Open Tailscale sign-in
                          </a>
                          <span class="small muted">This page updates by itself when you're done.</span>
                        </div>
                      )}
                    </Show>
                    <details class="small">
                      <summary>Use an auth key instead</summary>
                      <form class="row" onSubmit={signIn}>
                        <input
                          class="grow"
                          type="password"
                          placeholder="tskey-auth-…"
                          aria-label="Tailscale auth key"
                          autocomplete="off"
                          value={authKey()}
                          onInput={(e) => setAuthKey(e.currentTarget.value)}
                        />
                        <button class="btn" disabled={busy() || !authKey().trim()}>
                          Connect
                        </button>
                      </form>
                    </details>
                  </>
                }
              >
                <div class="ts-status">
                  <span class="dot ok" /> Connected as <b>{s().name}</b>
                  <Show when={s().tailnet}>{(t) => <span class="muted"> · {t()}</span>}</Show>
                </div>
                <div class="notify-row">
                  <span class="small">Serve MobiVibe and its previews on the tailnet</span>
                  <button
                    class={["switch", { on: s().serving }]}
                    role="switch"
                    aria-checked={s().serving ? "true" : "false"}
                    aria-label="Serve MobiVibe on the tailnet"
                    disabled={busy()}
                    onClick={() => void act(() => api.tailscaleServe(connection(), !s().serving))}
                  >
                    <span />
                  </button>
                </div>
                <Show when={s().serving && s().url}>
                  {(url) => (
                    <div class="small">
                      Open <a href={url()} target="_blank" rel="noopener noreferrer">{url()}</a> on any device in your tailnet.
                    </div>
                  )}
                </Show>
                <div class="row">
                  <button
                    class="btn small"
                    disabled={busy()}
                    onClick={() => confirm("Sign this server out of Tailscale?") && void act(() => api.tailscaleLogout(connection()))}
                  >
                    Sign out of Tailscale
                  </button>
                </div>
              </Show>
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}

/** Git for the agents: who commits, GitHub sign-in, an SSH key, and tokens for self-hosted servers. */
function GitSection() {
  const [git, setGit] = createSignal<GitAccounts | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [name, setName] = createSignal<string | null>(null);
  const [email, setEmail] = createSignal<string | null>(null);
  const [ghHost, setGhHost] = createSignal("");
  const [trustInput, setTrustInput] = createSignal("");
  const [trusted, setTrusted] = createSignal<{ host: string; prints: string[] } | null>(null);
  const [tokenHost, setTokenHost] = createSignal("");
  const [tokenUser, setTokenUser] = createSignal("");
  const [token, setToken] = createSignal("");

  const load = async () => {
    try {
      setGit(await api.gitAccounts(connection()));
    } catch (error) {
      showError(error);
    }
  };

  onSettled(() => {
    void load();
    // While GitHub waits for the code, notice when it's been entered.
    const timer = setInterval(() => git()?.githubLogin && void load(), 2500);
    return () => clearInterval(timer);
  });

  const act = async (fn: () => Promise<GitAccounts>) => {
    setBusy(true);
    try {
      setGit(await fn());
      return true;
    } catch (error) {
      showError(error);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const c = () => connection();

  return (
    <Show when={git()} fallback={<div class="small muted settings-loading">Loading…</div>}>
      {(g) => (
        <>
          <section>
            <h3>Commit as</h3>
            <p class="small muted">The name and email on the agents' commits.</p>
            <form
              class="stack"
              onSubmit={(e) => {
                e.preventDefault();
                void act(() => api.gitIdentity(c(), name() ?? g().name, email() ?? g().email)).then(
                  (ok) => ok && (setName(null), setEmail(null)),
                );
              }}
            >
              <input placeholder="Name" aria-label="Commit name" value={name() ?? g().name} onInput={(e) => setName(e.currentTarget.value)} />
              <div class="row">
                <input
                  class="grow"
                  type="email"
                  placeholder="Email"
                  aria-label="Commit email"
                  value={email() ?? g().email}
                  onInput={(e) => setEmail(e.currentTarget.value)}
                />
                <button class="btn primary" disabled={busy() || (name() === null && email() === null)}>
                  Save
                </button>
              </div>
            </form>
          </section>

          <section>
            <h3>GitHub</h3>
            <Show
              when={g().gh}
              fallback={<div class="notice small">The GitHub CLI (gh) isn't installed on the server. The Docker image includes it.</div>}
            >
              <p class="small muted">
                Lets the agents clone private repositories, push and open pull requests over HTTPS.
              </p>
              <For each={g().github}>
                {(a) => (
                  <div class="secret-row">
                    <span class={["dot", { ok: a.ok }]} />
                    <span class="grow">
                      <b>{a.user}</b> <span class="small muted">on {a.host}{a.ok ? "" : " · needs signing in again"}</span>
                    </span>
                    <button
                      class="btn small"
                      disabled={busy()}
                      onClick={() => confirm(`Sign ${a.user} out of ${a.host}?`) && void act(() => api.githubLogout(c(), a.host, a.user))}
                    >
                      Sign out
                    </button>
                  </div>
                )}
              </For>
              <Show
                when={g().githubLogin}
                fallback={
                  <>
                    <div class="row wrap">
                      <button class="btn primary" disabled={busy()} onClick={() => void act(() => api.githubLogin(c(), ghHost().trim() || undefined))}>
                        {busy() ? "Starting…" : g().github.length ? "Add a GitHub account" : "Sign in to GitHub"}
                      </button>
                    </div>
                    <details class="small">
                      <summary>GitHub Enterprise</summary>
                      <input
                        placeholder="github.example.com"
                        aria-label="GitHub Enterprise server"
                        value={ghHost()}
                        onInput={(e) => setGhHost(e.currentTarget.value)}
                      />
                    </details>
                  </>
                }
              >
                {(l) => (
                  <div class="login-step">
                    <span class="small">Enter this code on {l().host}:</span>
                    <div class="row">
                      <code class="device-code">{l().code}</code>
                      <CopyText text={l().code} />
                    </div>
                    <a class="btn primary" href={l().url} target="_blank" rel="noopener noreferrer">
                      <Icon name="external-link" size={16} /> Open {l().host}
                    </a>
                    <span class="small muted">This updates by itself when you're done.</span>
                    <button class="btn small" onClick={() => void act(() => api.githubCancel(c()))}>
                      Cancel
                    </button>
                  </div>
                )}
              </Show>
            </Show>
          </section>

          <section>
            <h3>SSH key</h3>
            <Show
              when={g().sshKey}
              fallback={
                <>
                  <p class="small muted">
                    For git servers reached over SSH (git@…). The key is made on the server and never leaves it; you add its
                    public half to your git server.
                  </p>
                  <div class="row">
                    <button class="btn" disabled={busy()} onClick={() => void act(() => api.createSshKey(c()))}>
                      <Icon name="key" size={16} /> Create an SSH key
                    </button>
                  </div>
                </>
              }
            >
              {(key) => (
                <>
                  <p class="small muted">Add this public key to your account on each git server.</p>
                  <textarea class="ssh-key" readonly rows={3} value={key()} onFocus={(e) => e.currentTarget.select()} />
                  <div class="row wrap">
                    <CopyText text={key()} label="Copy key" />
                    <a class="btn small" href="https://github.com/settings/ssh/new" target="_blank" rel="noopener noreferrer">
                      Add to GitHub
                    </a>
                    <a class="btn small" href="https://gitlab.com/-/user_settings/ssh_keys" target="_blank" rel="noopener noreferrer">
                      Add to GitLab
                    </a>
                  </div>
                  <span class="small muted">On Gitea, Forgejo or your own GitLab: Settings → SSH keys.</span>
                </>
              )}
            </Show>
            <form
              class="row"
              onSubmit={(e) => {
                e.preventDefault();
                const host = trustInput().trim();
                setBusy(true);
                api
                  .trustHost(c(), host)
                  .then((r) => {
                    setGit(r);
                    setTrusted({ host, prints: r.fingerprints });
                    setTrustInput("");
                  }, showError)
                  .finally(() => setBusy(false));
              }}
            >
              <input
                class="grow"
                placeholder="Trust a server: git.example.com or host:2222"
                aria-label="SSH server to trust"
                autocapitalize="off"
                spellcheck={false}
                value={trustInput()}
                onInput={(e) => setTrustInput(e.currentTarget.value)}
              />
              <button class="btn" disabled={busy() || !trustInput().trim()}>
                Trust
              </button>
            </form>
            <Show when={trusted()}>
              {(t) => (
                <div class="notice small">
                  Trusted {t().host}. Check these match what its admin shows:
                  <For each={t().prints}>{(p) => <code class="fingerprint">{p}</code>}</For>
                </div>
              )}
            </Show>
            <Show when={g().knownHosts.length > 0}>
              <span class="small muted">Trusted: {g().knownHosts.join(", ")}</span>
            </Show>
          </section>

          <section>
            <h3>Self-hosted servers</h3>
            <p class="small muted">
              An access token for a GitLab, Gitea, Forgejo or other server over HTTPS. Git keeps it on the server and it
              isn't shown again.
            </p>
            <For each={g().tokens}>
              {(t) => (
                <div class="secret-row">
                  <Icon name="server" size={16} />
                  <span class="grow">
                    <b>{t.host}</b> <span class="small muted">as {t.user}</span>
                  </span>
                  <button
                    class="icon-btn small"
                    aria-label={`Remove the token for ${t.host}`}
                    onClick={() => confirm(`Remove the token for ${t.host}?`) && void act(() => api.removeGitToken(c(), t.host, t.user))}
                  >
                    <Icon name="x" size={15} />
                  </button>
                </div>
              )}
            </For>
            <form
              class="stack"
              onSubmit={(e) => {
                e.preventDefault();
                void act(() => api.addGitToken(c(), tokenHost().trim(), tokenUser().trim(), token().trim())).then(
                  (ok) => ok && (setTokenHost(""), setTokenUser(""), setToken("")),
                );
              }}
            >
              <input
                placeholder="Server, e.g. git.example.com"
                aria-label="Server"
                autocapitalize="off"
                spellcheck={false}
                value={tokenHost()}
                onInput={(e) => setTokenHost(e.currentTarget.value)}
              />
              <div class="row">
                <input
                  class="grow"
                  placeholder="User name"
                  aria-label="User name"
                  autocapitalize="off"
                  spellcheck={false}
                  value={tokenUser()}
                  onInput={(e) => setTokenUser(e.currentTarget.value)}
                />
                <input
                  class="grow"
                  type="password"
                  placeholder="Token"
                  aria-label="Token"
                  autocomplete="off"
                  value={token()}
                  onInput={(e) => setToken(e.currentTarget.value)}
                />
              </div>
              <button class="btn primary" disabled={busy() || !tokenHost().trim() || !tokenUser().trim() || !token().trim()}>
                Save token
              </button>
            </form>
          </section>
        </>
      )}
    </Show>
  );
}

function CopyText(props: { text: string; label?: string }) {
  const [done, setDone] = createSignal(false);
  return (
    <button
      class="btn small"
      aria-label={props.label ?? "Copy"}
      onClick={() =>
        void navigator.clipboard.writeText(props.text).then(
          () => (setDone(true), setTimeout(() => setDone(false), 1500)),
          () => prompt("Copy:", props.text),
        )
      }
    >
      <Icon name={done() ? "check" : "copy"} size={15} />
      {props.label ? ` ${done() ? "Copied" : props.label}` : ""}
    </button>
  );
}

/** Defaults for new sessions: own branch or in place, and agent reviews. */
function SessionVersionsSetting() {
  const [settings, setSettings] = createSignal<AppSettings | null>(null);
  onSettled(() => void api.settings(connection()).then(setSettings, showError));
  const change = (patch: Partial<AppSettings>) => void api.setSettings(connection(), patch).then(setSettings, showError);
  return (
    <section>
      <h3>New sessions</h3>
      <Show when={settings()}>
        {(s) => (
          <>
            <label class="field">
              <span>Where the agent works, in a git repository</span>
              <select value={s().sessionMode} onChange={(e) => change({ sessionMode: e.currentTarget.value as AppSettings["sessionMode"] })}>
                <option value="worktree">On its own branch</option>
                <option value="inplace">Right in the project folder</option>
              </select>
            </label>
            <p class="small muted">
              On its own branch, each session gets a git worktree: a separate copy of the project, so sessions don't step
              on each other or on your work. You review the changes, then merge, squash, open a pull request or discard.
              Files git ignores (node_modules, .env) aren't copied; the agent is told to install dependencies.
            </p>
            <label class="check">
              <input type="checkbox" checked={s().autoReview} onChange={(e) => change({ autoReview: e.currentTarget.checked })} />
              Have an agent review the changes after each turn
            </label>
            <p class="small muted">Uses the session's own agent, so it costs about as much as a short turn. You can change it per session.</p>
          </>
        )}
      </Show>
    </section>
  );
}

/** When the agents may use their browser tools (screenshots, videos, app tests). */
function BrowserToolsSetting() {
  const [settings, setSettings] = createSignal<AppSettings | null>(null);
  onSettled(() => void api.settings(connection()).then(setSettings, showError));
  const change = (browserTools: AppSettings["browserTools"]) =>
    void api.setSettings(connection(), { browserTools }).then(setSettings, showError);

  return (
    <section>
      <h3>Screenshots and videos</h3>
      <p class="small muted">
        When agents may open your app in a browser to take screenshots, record videos and test it. Each screenshot the
        agent looks at adds roughly 600 to 900 tokens to the conversation.
      </p>
      <Show when={settings()}>
        {(s) => (
          <select aria-label="When agents take screenshots" value={s().browserTools} onChange={(e) => change(e.currentTarget.value as AppSettings["browserTools"])}>
            <option value="ask">Only when I ask for one</option>
            <option value="auto">When the agent thinks it helps</option>
            <option value="off">Never (no browser tools)</option>
          </select>
        )}
      </Show>
      <Show when={settings()}>
        {(s) => (
          <label class="field">
            <span>Which sites the browser may open</span>
            <select
              value={s().browserSites}
              onChange={(e) =>
                void api.setSettings(connection(), { browserSites: e.currentTarget.value as AppSettings["browserSites"] }).then(setSettings, showError)
              }
            >
              <option value="local">Only this machine's (your dev servers)</option>
              <option value="any">Any website</option>
            </select>
          </label>
        )}
      </Show>
      <Show when={settings()}>
        {(s) => (
          <label class="field">
            <span>Keep screenshots and videos</span>
            <select
              value={String(s().captureDays)}
              onChange={(e) => void api.setSettings(connection(), { captureDays: Number(e.currentTarget.value) }).then(setSettings, showError)}
            >
              <For each={[7, 30, 90, 365].includes(s().captureDays) || s().captureDays === 0 ? [] : [s().captureDays]}>
                {(d) => <option value={String(d)}>{d} days</option>}
              </For>
              <option value="7">7 days</option>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="365">1 year</option>
              <option value="0">Forever</option>
            </select>
          </label>
        )}
      </Show>
      <span class="small muted">Applies to sessions started or reopened after the change.</span>
    </section>
  );
}
