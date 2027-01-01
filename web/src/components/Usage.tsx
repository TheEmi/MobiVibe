import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { api } from "../lib/api.ts";
import { connection, showError, state } from "../lib/store.ts";
import type { AgentAccounts } from "../../../shared/protocol.ts";
import { Icon } from "./Icon.tsx";

/** 45200 → "45.2k" */
export function tokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1)}M`;
}

function resetsIn(at: number | null): string {
  if (!at) return "";
  const mins = Math.max(0, Math.round((at - Date.now()) / 60_000));
  if (mins < 60) return `resets in ${mins} min`;
  const hours = mins / 60;
  if (hours < 48) return `resets in ${Math.round(hours)} h`;
  return `resets in ${Math.round(hours / 24)} days`;
}

/** Subscription limits as bars: how much of each window is used. */
export function LimitBars(props: { limits: AgentAccounts["limits"] }) {
  return (
    <div class="limits">
      <For each={props.limits}>
        {(l) => (
          <div class="limit">
            <div class="limit-head">
              <span>{l.label}</span>
              <span class="muted">
                {l.used === null ? "no data" : `${Math.round(l.used * 100)}% used`}
                {l.resetsAt ? ` · ${resetsIn(l.resetsAt)}` : ""}
              </span>
            </div>
            <div class={["bar", l.status === "exhausted" || (l.used ?? 0) >= 0.9 ? "bad" : l.status === "warning" || (l.used ?? 0) >= 0.7 ? "warn" : ""]}>
              <span style={{ width: `${Math.min(100, Math.round((l.used ?? 0) * 100))}%` }} />
            </div>
          </div>
        )}
      </For>
    </div>
  );
}

/** What each agent is signed in to, with its keys and limits (Settings → Agents). */
export function AgentAccountsList() {
  const [list, setList] = createSignal<AgentAccounts[] | null>(null);
  const [busy, setBusy] = createSignal(false);
  const load = async (refresh = false) => {
    setBusy(true);
    try {
      setList(await api.agentAccounts(connection(), refresh));
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  };
  onSettled(() => void load());
  const name = (id: string) => state.harnesses.find((h) => h.id === id)?.name ?? id;

  return (
    <section>
      <h3 class="row">
        <span class="grow">Signed in</span>
        <button class="icon-btn small" aria-label="Check again" disabled={busy()} onClick={() => void load(true)}>
          <Icon name="refresh" size={15} />
        </button>
      </h3>
      <Show when={list()} fallback={<div class="small muted">Asking the agents…</div>}>
        {(l) => (
          <For each={l()} fallback={<div class="small muted">No agent to ask.</div>}>
            {(a) => (
              <div class="agent-accounts">
                <div class="agent-accounts-head">
                  <b>{name(a.harnessId)}</b>
                  <Show when={a.plan}>{(p) => <span class="chip">{p()}</span>}</Show>
                </div>
                <Show when={a.error}>{(e) => <div class="small muted">{e()}</div>}</Show>
                <Show
                  when={a.accounts.length > 0}
                  fallback={<Show when={!a.error}><div class="small warn-text">Not signed in, and no key. Sign in below or add a key above.</div></Show>}
                >
                  <For each={a.accounts}>
                    {(acc) => (
                      <div class="account-row small">
                        <Icon name={acc.kind === "login" ? "user" : "key"} size={14} />
                        <span class="account-provider">{acc.provider}</span>
                        <span class="muted grow">{acc.kind === "login" ? acc.label : `key ${acc.label}`}</span>
                      </div>
                    )}
                  </For>
                </Show>
                <Show when={a.limits.length > 0}>
                  <LimitBars limits={a.limits} />
                </Show>
              </div>
            )}
          </For>
        )}
      </Show>
    </section>
  );
}

/** A session's usage: the context, the tokens its turns used, and the agent's subscription limits. */
export function UsagePanel(props: { sessionId: string; onClose: () => void }) {
  const view = createMemo(() => state.views[props.sessionId]);
  const summary = createMemo(() => state.sessions.find((s) => s.sessionId === props.sessionId));
  const [accounts, setAccounts] = createSignal<AgentAccounts | null | undefined>(undefined);

  onSettled(() => {
    void api.agentAccounts(connection()).then(
      (list) => setAccounts(list.find((a) => a.harnessId === summary()?.harnessId) ?? null),
      () => setAccounts(null),
    );
  });

  return (
    <div class="usage-panel" onKeyDown={(e) => e.key === "Escape" && props.onClose()}>
      <Show when={view()?.usage}>
        {(u) => (
          <div class="usage-block">
            <div class="limit-head">
              <b>Context</b>
              <span class="muted">
                {tokens(u().used)} of {tokens(u().size)}
              </span>
            </div>
            <div class={["bar", u().used / Math.max(u().size, 1) >= 0.85 ? "warn" : ""]}>
              <span style={{ width: `${Math.min(100, Math.round((u().used / Math.max(u().size, 1)) * 100))}%` }} />
            </div>
            <span class="small muted">How full the model's memory of this conversation is. Near the end, the agent compacts it.</span>
          </div>
        )}
      </Show>
      <Show when={view()?.tokens}>
        {(t) => (
          <div class="usage-block">
            <b>This session</b>
            <div class="token-grid small">
              <span>Input</span>
              <span>{tokens(t().input)}</span>
              <span>Output</span>
              <span>{tokens(t().output)}</span>
              <Show when={t().cacheRead}>
                <span>Cache reads</span>
                <span>{tokens(t().cacheRead)}</span>
              </Show>
              <Show when={t().cacheWrite}>
                <span>Cache writes</span>
                <span>{tokens(t().cacheWrite)}</span>
              </Show>
            </div>
            <span class="small muted">
              Over {t().turns} turn{t().turns === 1 ? "" : "s"}, as the agent reports them.
            </span>
          </div>
        )}
      </Show>
      <Show when={view()?.usage?.cost}>
        {(c) => (
          <div class="usage-block">
            <div class="limit-head">
              <b>Cost at API prices</b>
              <span class="muted">{c()}</span>
            </div>
            <span class="small muted">
              The agent's estimate, at pay-per-token prices. On a subscription (Claude Pro/Max, ChatGPT) you don't pay this:
              the limits below are what counts.
            </span>
          </div>
        )}
      </Show>
      <div class="usage-block">
        <b>Subscription limits</b>
        <Show when={accounts() !== undefined} fallback={<span class="small muted">Asking the agent…</span>}>
          <Show
            when={accounts()?.limits.length}
            fallback={<span class="small muted">The agent reports no subscription limits (using a key, or it can't tell).</span>}
          >
            <LimitBars limits={accounts()!.limits} />
          </Show>
        </Show>
      </div>
    </div>
  );
}
