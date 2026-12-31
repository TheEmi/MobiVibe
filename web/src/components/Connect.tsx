import { createSignal } from "solid-js";
import { api } from "../lib/api.ts";
import { servedByGateway } from "../lib/platform.ts";
import { connect, showError } from "../lib/store.ts";

export function Connect() {
  const [baseUrl, setBaseUrl] = createSignal("");
  const [token, setToken] = createSignal("");
  const [busy, setBusy] = createSignal(false);

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    const conn = { baseUrl: baseUrl().trim().replace(/\/$/, ""), token: token().trim() };
    setBusy(true);
    try {
      await api.harnesses(conn); // fails fast on a wrong URL or token
      connect(conn);
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="connect">
      <form class="connect-card" onSubmit={submit}>
        <h1>MobiVibe</h1>
        <p class="muted">Connect to the gateway running on your server.</p>
        <label class="field">
          <span>Server URL</span>
          <input
            inputmode="url"
            autocapitalize="off"
            placeholder={servedByGateway ? "Leave empty to use this page's server" : "https://your-server.tailnet.ts.net"}
            value={baseUrl()}
            onInput={(e) => setBaseUrl(e.currentTarget.value)}
          />
        </label>
        <label class="field">
          <span>Access token</span>
          <input
            type="password"
            autocomplete="current-password"
            placeholder="From ~/.config/mobivibe/token"
            value={token()}
            onInput={(e) => setToken(e.currentTarget.value)}
          />
        </label>
        <button class="btn primary wide" disabled={busy() || !token().trim() || (!servedByGateway && !baseUrl().trim())}>
          {busy() ? "Connecting…" : "Connect"}
        </button>
        <p class="small muted">
          Tip: the gateway prints a link with the token in it when it starts. Opening that link signs you in.
        </p>
      </form>
    </div>
  );
}
