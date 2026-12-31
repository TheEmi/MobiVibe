import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { api } from "../lib/api.ts";
import { cancelTurn, connection, sendPrompt, showError, state } from "../lib/store.ts";
import { fileToBase64, formatBytes } from "../lib/util.ts";
import type { Attachment } from "../../../shared/protocol.ts";
import { Markdown } from "./Markdown.tsx";
import { PermissionCard } from "./PermissionCard.tsx";
import { ToolCard } from "./ToolCard.tsx";

/** Touch devices: Enter inserts a newline and the send button sends. */
const coarsePointer = window.matchMedia("(pointer: coarse)").matches;

const MAX_ATTACHMENT = 10 * 1024 * 1024;
const MAX_TOTAL = 25 * 1024 * 1024;

interface Pending {
  file: File;
  preview: string | null;
}

export function ChatPanel(props: { sessionId: string }) {
  const view = createMemo(() => state.views[props.sessionId]);
  const summary = createMemo(() => state.sessions.find((s) => s.sessionId === props.sessionId));
  const items = createMemo(() => view()?.items ?? []);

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
  const [files, setFiles] = createSignal<Pending[]>([]);
  const [sending, setSending] = createSignal(false);
  const [reopening, setReopening] = createSignal(false);
  let input: HTMLTextAreaElement | undefined;
  let picker: HTMLInputElement | undefined;

  const commandMatches = createMemo(() => {
    const text = draft();
    if (!text.startsWith("/") || text.includes(" ")) return [];
    const query = text.slice(1).toLowerCase();
    return (view()?.commands ?? []).filter((c) => c.name.toLowerCase().startsWith(query)).slice(0, 8);
  });

  function addFiles(list: FileList | File[]) {
    const accepted: Pending[] = [];
    for (const file of Array.from(list)) {
      if (file.type.startsWith("image/") && !summary()?.accepts.images) {
        showError(`This harness can't take images (${file.name}).`);
        continue;
      }
      if (file.size > MAX_ATTACHMENT) {
        showError(`${file.name} is ${formatBytes(file.size)}; the limit is ${formatBytes(MAX_ATTACHMENT)}.`);
        continue;
      }
      accepted.push({ file, preview: file.type.startsWith("image/") ? URL.createObjectURL(file) : null });
    }
    if (accepted.length) setFiles((current) => [...current, ...accepted]);
  }

  function removeFile(index: number) {
    setFiles((current) => {
      const gone = current[index];
      if (gone?.preview) URL.revokeObjectURL(gone.preview);
      return current.filter((_, i) => i !== index);
    });
  }

  const submit = async () => {
    const text = draft().trim();
    const s = summary();
    const pending = files();
    if ((!text && pending.length === 0) || !s?.live || s.running || sending()) return;
    const total = pending.reduce((n, p) => n + p.file.size, 0);
    if (total > MAX_TOTAL) return showError(`Attachments add up to ${formatBytes(total)}; the limit is ${formatBytes(MAX_TOTAL)}.`);

    setSending(true);
    try {
      const attachments: Attachment[] = await Promise.all(
        pending.map(async ({ file }) => ({
          name: file.name,
          mimeType: file.type || "text/plain",
          data: await fileToBase64(file),
        })),
      );
      if (!sendPrompt(props.sessionId, text || "(see attached)", attachments)) return showError("Not connected to the gateway");
      stick = true;
      setDraft("");
      for (const p of pending) if (p.preview) URL.revokeObjectURL(p.preview);
      setFiles([]);
      if (input) input.style.height = "auto";
    } catch (error) {
      showError(error);
    } finally {
      setSending(false);
    }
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

  return (
    <div class="panel chat">
      <div class="transcript" ref={(el) => (scroller = el)} onScroll={onScroll}>
        <Show when={view()} fallback={<div class="empty">Loading…</div>}>
          <Show when={items().length > 0} fallback={<div class="empty">Say what you want to build.</div>}>
            <For each={items()}>
              {(item) => (
                <Switch>
                  <Match when={item.kind === "user" ? item : null}>
                    {(it) => (
                      <div class="msg user">
                        {it().text}
                        <Show when={it().attachments.length > 0}>
                          <div class="msg-files">
                            <For each={it().attachments}>{(name) => <span class="chip">📎 {name}</span>}</For>
                          </div>
                        </Show>
                      </div>
                    )}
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
          <Show when={files().length > 0}>
            <div class="attachments">
              <For each={files()}>
                {(pending, i) => (
                  <div class="attachment">
                    <Show when={pending.preview} fallback={<span class="attachment-icon">📄</span>}>
                      {(src) => <img src={src()} alt="" />}
                    </Show>
                    <span class="attachment-name">{pending.file.name}</span>
                    <button class="icon-btn small" aria-label={`Remove ${pending.file.name}`} onClick={() => removeFile(i())}>
                      ✕
                    </button>
                  </div>
                )}
              </For>
            </div>
          </Show>
          <div class="composer-row">
            <input
              ref={(el) => (picker = el)}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                if (e.currentTarget.files) addFiles(e.currentTarget.files);
                e.currentTarget.value = "";
              }}
            />
            <button class="icon-btn attach" aria-label="Attach files" onClick={() => picker?.click()}>
              📎
            </button>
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
              onPaste={(e) => {
                const pasted = e.clipboardData?.files;
                if (pasted && pasted.length > 0) {
                  e.preventDefault();
                  addFiles(pasted);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !coarsePointer && !e.isComposing) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
            <Show
              when={summary()?.running}
              fallback={
                <button
                  class="send"
                  aria-label="Send"
                  disabled={(!draft().trim() && files().length === 0) || sending()}
                  onClick={() => void submit()}
                >
                  ↑
                </button>
              }
            >
              <button class="send stop" aria-label="Stop" onClick={() => cancelTurn(props.sessionId)}>
                ■
              </button>
            </Show>
          </div>
        </div>
      </Show>
    </div>
  );
}
