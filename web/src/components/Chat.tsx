import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { api } from "../lib/api.ts";
import {
  cancelTurn,
  connection,
  follow,
  openSessionView,
  sendPrompt,
  showError,
  state,
} from "../lib/store.ts";
import { Markdown } from "./Markdown.tsx";
import { PermissionCard } from "./PermissionCard.tsx";
import { ToolCard } from "./ToolCard.tsx";

/** Touch devices: Enter inserts a newline and the send button sends. */
const coarsePointer = window.matchMedia("(pointer: coarse)").matches;

export function basename(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

export function Chat(props: { sessionId: string }) {
  const view = createMemo(() => state.views[props.sessionId]);
  const summary = createMemo(() => state.sessions.find((s) => s.sessionId === props.sessionId));
  const items = createMemo(() => view()?.items ?? []);

  createEffect(
    () => props.sessionId,
    (id) => follow(id),
  );

  // ---- auto-scroll: follow new output while the user is at the bottom ----
  let scroller: HTMLDivElement | undefined;
  let stick = true;
  const onScroll = () => {
    if (!scroller) return;
    stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  };
  const growth = createMemo(() => {
    const list = items();
    const last = list[list.length - 1];
    const size = last && "text" in last ? last.text.length : last?.kind === "tool" ? last.status + last.content.length : "";
    return `${props.sessionId}:${list.length}:${size}`;
  });
  createEffect(growth, () => {
    if (stick && scroller) requestAnimationFrame(() => scroller && (scroller.scrollTop = scroller.scrollHeight));
  });

  // ---- composer --------------------------------------------------------
  const [draft, setDraft] = createSignal("");
  let input: HTMLTextAreaElement | undefined;
  const [reopening, setReopening] = createSignal(false);

  const commandMatches = createMemo(() => {
    const text = draft();
    if (!text.startsWith("/") || text.includes(" ")) return [];
    const query = text.slice(1).toLowerCase();
    return (view()?.commands ?? []).filter((c) => c.name.toLowerCase().startsWith(query)).slice(0, 8);
  });

  const submit = () => {
    const text = draft().trim();
    const s = summary();
    if (!text || !s?.live || s.running) return;
    if (!sendPrompt(props.sessionId, text)) return showError("Not connected to the gateway");
    stick = true;
    setDraft("");
    if (input) input.style.height = "auto";
  };

  const reopen = async () => {
    const s = summary();
    if (!s) return;
    setReopening(true);
    try {
      await api.openSession(connection(), { harnessId: s.harnessId, sessionId: s.sessionId, cwd: s.cwd });
    } catch (error) {
      showError(error);
    } finally {
      setReopening(false);
    }
  };

  const harnessName = () => state.harnesses.find((h) => h.id === summary()?.harnessId)?.name ?? summary()?.harnessId;

  return (
    <section class="chat">
      <header class="chat-head">
        <button class="icon-btn back" aria-label="Back" onClick={() => openSessionView(null)}>
          ‹
        </button>
        <div class="chat-title">
          <div class="chat-name">{summary()?.title || basename(summary()?.cwd ?? "Session")}</div>
          <div class="chat-meta">
            {harnessName()} · {summary()?.cwd}
          </div>
        </div>
        <Show when={view()?.usage}>
          {(u) => (
            <div class="usage" title="Context used">
              {Math.round((u().used / Math.max(u().size, 1)) * 100)}%
              <Show when={u().cost}>{(c) => <span> · {c()}</span>}</Show>
            </div>
          )}
        </Show>
      </header>

      <div class="transcript" ref={(el) => (scroller = el)} onScroll={onScroll}>
        <Show when={view()} fallback={<div class="empty">Loading…</div>}>
          <Show when={items().length > 0} fallback={<div class="empty">Say what you want to build.</div>}>
            <For each={items()}>
              {(item) => (
                <Switch>
                  <Match when={item.kind === "user" ? item : null}>
                    {(it) => <div class="msg user">{it().text}</div>}
                  </Match>
                  <Match when={item.kind === "agent" ? item : null}>
                    {(it) => (
                      <div class="msg agent">
                        <Markdown text={it().text} />
                      </div>
                    )}
                  </Match>
                  <Match when={item.kind === "thought" ? item : null}>
                    {(it) => (
                      <details class="thought">
                        <summary>Thinking</summary>
                        <div class="thought-text">{it().text}</div>
                      </details>
                    )}
                  </Match>
                  <Match when={item.kind === "tool" ? item : null}>{(it) => <ToolCard item={it()} />}</Match>
                  <Match when={item.kind === "permission" ? item : null}>
                    {(it) => <PermissionCard sessionId={props.sessionId} item={it()} />}
                  </Match>
                  <Match when={item.kind === "notice" ? item : null}>
                    {(it) => <div class={["notice", it().severity]}>{it().text}</div>}
                  </Match>
                  <Match when={item.kind === "stop" ? item : null}>
                    {(it) => <div class="stop">{it().reason}</div>}
                  </Match>
                </Switch>
              )}
            </For>
          </Show>
        </Show>
        <Show when={summary()?.running}>
          <div class="working">
            <span class="dots" /> working
          </div>
        </Show>
      </div>

      <Show when={(view()?.plan.length ?? 0) > 0}>
        <details class="plan">
          <summary>
            Plan · {view()!.plan.filter((e) => e.status === "completed").length}/{view()!.plan.length}
          </summary>
          <ol>
            <For each={view()!.plan}>{(entry) => <li class={`plan-${entry.status}`}>{entry.content}</li>}</For>
          </ol>
        </details>
      </Show>

      <Show
        when={summary()?.live ?? true}
        fallback={
          <div class="composer closed">
            <span>This session is closed.</span>
            <button class="btn" disabled={reopening()} onClick={reopen}>
              {reopening() ? "Reopening…" : "Reopen"}
            </button>
          </div>
        }
      >
        <div class="composer">
          <Show when={commandMatches().length > 0}>
            <div class="commands">
              <For each={commandMatches()}>
                {(cmd) => (
                  <button class="command" onClick={() => setDraft(`/${cmd.name} `)}>
                    <b>/{cmd.name}</b> <span>{cmd.description}</span>
                  </button>
                )}
              </For>
            </div>
          </Show>
          <textarea
            ref={(el) => (input = el)}
            rows={1}
            placeholder={summary()?.running ? "The agent is working…" : "Message the agent"}
            value={draft()}
            onInput={(e) => {
              setDraft(e.currentTarget.value);
              e.currentTarget.style.height = "auto";
              e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, 220)}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !coarsePointer && !e.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <Show
            when={summary()?.running}
            fallback={
              <button class="send" aria-label="Send" disabled={!draft().trim()} onClick={submit}>
                ↑
              </button>
            }
          >
            <button class="send stop" aria-label="Stop" onClick={() => cancelTurn(props.sessionId)}>
              ■
            </button>
          </Show>
        </div>
      </Show>
    </section>
  );
}
