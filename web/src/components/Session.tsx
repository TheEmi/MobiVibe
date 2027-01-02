import { createEffect, createMemo, createSignal, For, lazy, Match, Show, Switch, untrack } from "solid-js";
import type { SessionConfigOption, SessionConfigSelectOption } from "@agentclientprotocol/sdk";
import {
  connection,
  follow,
  openSessionView,
  setApprovals,
  setConfigOption,
  setDrawerOpen,
  setMode,
  showError,
  state,
  tabRequest,
} from "../lib/store.ts";
import { api } from "../lib/api.ts";
import { UsagePanel } from "./Usage.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import type { ApprovalPolicy, SessionNotify, SessionChange } from "../../../shared/protocol.ts";
import { basename } from "../lib/util.ts";
import { ChatPanel } from "./ChatPanel.tsx";
import { FilesPanel } from "./FilesPanel.tsx";
import { VersionsPanel } from "./Versions.tsx";
import { PreviewPanel } from "./PreviewPanel.tsx";

// xterm.js is the biggest dependency: load it only when a terminal is opened.
const TerminalPanel = lazy(() => import("./TerminalPanel.tsx"));

type Tab = "chat" | "files" | "git" | "terminal" | "preview";
const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: "chat", label: "Chat", icon: "message" },
  { id: "files", label: "Files", icon: "folder" },
  { id: "git", label: "Git", icon: "git-branch" },
  { id: "terminal", label: "Terminal", icon: "terminal" },
  { id: "preview", label: "Preview", icon: "window" },
];

const APPROVALS: { id: ApprovalPolicy; label: string }[] = [
  { id: "ask", label: "Ask me every time" },
  { id: "edits", label: "Allow reading and editing files in this folder" },
  { id: "all", label: "Allow everything" },
];

export function Session(props: { sessionId: string }) {
  const view = createMemo(() => state.views[props.sessionId]);
  const summary = createMemo(() => state.sessions.find((s) => s.sessionId === props.sessionId));
  const [tab, setTab] = createSignal<Tab>("chat");
  // Keep the terminal and the preview mounted once opened, so switching tabs doesn't lose them.
  const [terminalOpened, setTerminalOpened] = createSignal(false);
  const [previewOpened, setPreviewOpened] = createSignal(false);
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [usageOpen, setUsageOpen] = createSignal(false);
  // On phones the tabs live in a menu behind the ⋯ button, to leave the screen to the chat.
  const [tabMenuOpen, setTabMenuOpen] = createSignal(false);

  createEffect(
    () => props.sessionId,
    (id) => follow(id),
  );
  // Another part of the app asked to show a tab (e.g. a review card, or sending comments).
  createEffect(
    () => tabRequest(),
    (r) => {
      if (r && r.sessionId === props.sessionId) choose(r.tab as Tab);
    },
  );

  const harnessName = () => state.harnesses.find((h) => h.id === summary()?.harnessId)?.name ?? summary()?.harnessId;
  /** The model's display name, from the config option the harness marks as the model. */
  const modelName = createMemo(() => {
    const option = view()?.configOptions.find((o) => o.category === "model" || o.id === "model");
    return option?.type === "select" ? optionLabel(option) : null;
  });

  const choose = (id: Tab) => {
    if (id === "terminal") setTerminalOpened(true);
    if (id === "preview") setPreviewOpened(true);
    setTab(id);
  };

  return (
    <section class="session-screen">
      <header class="chat-head">
        <button class="icon-btn menu-btn" aria-label="Sessions" onClick={() => setDrawerOpen(true)}>
          <Icon name="menu" size={20} />
        </button>
        <div class="chat-title">
          <div class="chat-name">{summary()?.title || basename(summary()?.workspace?.repo ?? summary()?.cwd ?? "Session")}</div>
          <div class="chat-meta">
            {harnessName()}
            <Show when={modelName()}>{(m) => <> · {m()}</>}</Show> · {summary()?.workspace?.repo ?? summary()?.cwd}
          </div>
        </div>
        <Show when={view()?.usage || view()?.tokens}>
          <button
            class={["usage", { on: usageOpen() }]}
            aria-label="Usage"
            title="Context used · tap for usage and limits"
            onClick={() => (setUsageOpen((v) => !v), setSettingsOpen(false))}
          >
            <Icon name="gauge" size={14} />
            <Show when={view()?.usage} fallback={<span>usage</span>}>
              {(u) => <span>{Math.round((u().used / Math.max(u().size, 1)) * 100)}%</span>}
            </Show>
          </button>
        </Show>
        <Show when={summary()}>
          <button
            class={["icon-btn", { on: settingsOpen() }]}
            aria-label="Session settings"
            onClick={() => (setSettingsOpen((o) => !o), setUsageOpen(false))}
          >
            <Icon name="settings" size={18} />
          </button>
        </Show>
        <div class="tab-more">
          <button
            class={["icon-btn", { on: tabMenuOpen() || tab() !== "chat" }]}
            aria-label="More views"
            aria-haspopup="menu"
            aria-expanded={tabMenuOpen() ? "true" : "false"}
            onClick={() => (setTabMenuOpen((o) => !o), setSettingsOpen(false), setUsageOpen(false))}
          >
            <Icon name="more" size={20} />
          </button>
          <Show when={tabMenuOpen()}>
            <div class="tab-menu-bg" onClick={() => setTabMenuOpen(false)} />
            <div class="tab-menu" role="menu" onKeyDown={(e) => e.key === "Escape" && setTabMenuOpen(false)}>
              <For each={TABS}>
                {(t) => (
                  <button
                    role="menuitemradio"
                    aria-checked={tab() === t.id ? "true" : "false"}
                    class={{ active: tab() === t.id }}
                    onClick={() => (choose(t.id), setTabMenuOpen(false))}
                  >
                    <Icon name={t.icon} size={18} />
                    <span>{t.label}</span>
                    <Show when={tab() === t.id}>
                      <Icon name="check" size={16} />
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      </header>

      <Show when={settingsOpen()}>
        <SessionSettings sessionId={props.sessionId} onClose={() => setSettingsOpen(false)} />
      </Show>
      <Show when={usageOpen()}>
        <UsagePanel sessionId={props.sessionId} onClose={() => setUsageOpen(false)} />
      </Show>

      <nav class="tabs" role="tablist">
        <For each={TABS}>
          {(t) => (
            <button role="tab" aria-selected={tab() === t.id ? "true" : "false"} class={{ active: tab() === t.id }} onClick={() => choose(t.id)}>
              <Icon name={t.icon} size={16} />
              <span>{t.label}</span>
            </button>
          )}
        </For>
      </nav>

      <div class="tab-body">
        <Switch>
          <Match when={tab() === "chat"}>
            <ChatPanel sessionId={props.sessionId} />
          </Match>
          <Match when={tab() === "files"}>
            <FilesPanel sessionId={props.sessionId} />
          </Match>
          <Match when={tab() === "git"}>
            <VersionsPanel sessionId={props.sessionId} />
          </Match>
        </Switch>
        <Show when={terminalOpened()}>
          <div class={["terminal-host", { hidden: tab() !== "terminal" }]}>
            <TerminalPanel sessionId={props.sessionId} visible={tab() === "terminal"} />
          </div>
        </Show>
        <Show when={previewOpened()}>
          <div class={["preview-host", { hidden: tab() !== "preview" }]}>
            <PreviewPanel sessionId={props.sessionId} visible={tab() === "preview"} />
          </div>
        </Show>
      </div>
    </section>
  );
}

function flatOptions(option: SessionConfigOption & { type: "select" }): SessionConfigSelectOption[] {
  return option.options.flatMap((o) => ("group" in o ? o.options : [o]));
}

function optionLabel(option: SessionConfigOption & { type: "select" }): string {
  return flatOptions(option).find((o) => o.value === option.currentValue)?.name ?? option.currentValue;
}

const NOTIFY: { id: SessionNotify; label: string }[] = [
  { id: "all", label: "Everything: done, permissions, failures" },
  { id: "needs", label: "Only when it needs me: permissions, failures" },
  { id: "off", label: "Nothing" },
];

/**
 * The session's settings, as a dialog like the app's: what the agent does (approvals, the
 * harness's own options, standing instructions) and the session itself (name, notifications,
 * where it works, closing and deleting it).
 */
function SessionSettings(props: { sessionId: string; onClose: () => void }) {
  const view = createMemo(() => state.views[props.sessionId]);
  const summary = createMemo(() => state.sessions.find((s) => s.sessionId === props.sessionId));
  const options = createMemo(() => view()?.configOptions ?? []);
  // Harnesses that expose modes as a config option too (omp does) shouldn't show it twice.
  const showModes = createMemo(() => {
    const modes = view()?.modes;
    return modes && !options().some((o) => o.category === "mode" || o.id === "mode") ? modes : null;
  });
  const [tab, setTab] = createSignal<"agent" | "session">("agent");
  const [busy, setBusy] = createSignal(false);

  const update = (change: SessionChange) => api.updateSession(connection(), props.sessionId, change).catch(showError);

  // Name: saved on Enter or leaving the field. Empty goes back to the agent's title.
  // The fields start from the session as it is when the dialog opens.
  const [name, setName] = createSignal(untrack(() => (summary()?.titleSet ? (summary()?.title ?? "") : "")));
  const saveName = () => {
    const next = name().trim();
    const current = summary()?.titleSet ? (summary()?.title ?? "") : "";
    if (next !== current) void update({ title: next });
  };

  const [instructions, setInstructions] = createSignal(untrack(() => summary()?.instructions ?? ""));
  const instructionsChanged = () => instructions().trim() !== (summary()?.instructions ?? "");

  const close = async () => {
    setBusy(true);
    try {
      const { deleted } = await api.closeSession(connection(), props.sessionId);
      props.onClose();
      if (deleted) openSessionView(null);
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const s = summary();
    if (!s) return;
    if (!confirm(`Delete “${s.title || basename(s.workspace?.repo ?? s.cwd)}”? Its conversation and screenshots go; this can't be undone.`)) return;
    setBusy(true);
    try {
      // An open session is let go by the agent first; closing one where nothing was asked deletes it already.
      const deleted = s.live ? (await api.closeSession(connection(), props.sessionId)).deleted : false;
      if (!deleted) await api.deleteSession(connection(), props.sessionId);
      props.onClose();
      openSessionView(null);
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="modal-bg" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="modal settings session-settings" role="dialog" aria-label="Session settings" onKeyDown={(e) => e.key === "Escape" && props.onClose()}>
        <div class="modal-head">
          <h2>Session settings</h2>
          <button class="icon-btn" aria-label="Close" onClick={() => props.onClose()}>
            <Icon name="x" />
          </button>
        </div>

        <div class="settings-tabs" role="tablist">
          <For
            each={[
              { id: "agent", label: "Agent", icon: "sliders" },
              { id: "session", label: "Session", icon: "message" },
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
        <Show when={tab() === "agent"}>
          <section>
            <label class="setting">
              <span title="Permission requests MobiVibe answers for you">Approvals</span>
              <select
                value={summary()?.approvals ?? "ask"}
                onChange={(e) => setApprovals(props.sessionId, e.currentTarget.value as ApprovalPolicy)}
              >
                <For each={APPROVALS}>{(a) => <option value={a.id}>{a.label}</option>}</For>
              </select>
            </label>
            <For each={options()}>
              {(option) => (
                <label class="setting">
                  <span title={option.description ?? undefined}>{option.name}</span>
                  <Switch>
                    <Match when={option.type === "select" ? option : null}>
                      {(select) => (
                        <select
                          value={select().currentValue}
                          onChange={(e) => setConfigOption(props.sessionId, select().id, e.currentTarget.value)}
                        >
                          <For each={select().options}>
                            {(entry) =>
                              "group" in entry ? (
                                <optgroup label={entry.name}>
                                  <For each={entry.options}>{(o) => <option value={o.value}>{o.name}</option>}</For>
                                </optgroup>
                              ) : (
                                <option value={entry.value}>{entry.name}</option>
                              )
                            }
                          </For>
                        </select>
                      )}
                    </Match>
                    <Match when={option.type === "boolean" ? option : null}>
                      {(flag) => (
                        <input
                          type="checkbox"
                          checked={flag().currentValue}
                          onChange={(e) => setConfigOption(props.sessionId, flag().id, e.currentTarget.checked)}
                        />
                      )}
                    </Match>
                  </Switch>
                </label>
              )}
            </For>
            <Show when={showModes()}>
              {(modes) => (
                <label class="setting">
                  <span>Mode</span>
                  <select value={modes().currentModeId} onChange={(e) => setMode(props.sessionId, e.currentTarget.value)}>
                    <For each={modes().availableModes}>{(m) => <option value={m.id}>{m.name}</option>}</For>
                  </select>
                </label>
              )}
            </Show>
            <Show when={!summary()?.reviewOf}>
              <label class="setting">
                <span title="After each turn that changes files, another agent reviews the changes and its findings show in the chat">
                  Review each turn
                </span>
                <input
                  type="checkbox"
                  checked={summary()?.autoReview ?? false}
                  onChange={(e) => void api.setAutoReview(connection(), props.sessionId, e.currentTarget.checked).catch(showError)}
                />
              </label>
            </Show>
          </section>

          <section>
            <h3>Instructions</h3>
            <p class="small muted">Sent to the agent with every message in this session, for example “use pnpm” or “don't touch the migrations”.</p>
            <textarea
              class="session-instructions"
              rows={5}
              maxlength={4000}
              placeholder="Nothing extra"
              value={instructions()}
              onInput={(e) => setInstructions(e.currentTarget.value)}
            />
            <div class="setting-actions">
              <Show when={instructionsChanged()}>
                <button class="btn small" onClick={() => setInstructions(summary()?.instructions ?? "")}>
                  Undo
                </button>
              </Show>
              <button
                class="btn small primary"
                disabled={!instructionsChanged()}
                onClick={() => void update({ instructions: instructions() })}
              >
                <Icon name="check" size={15} /> Save
              </button>
            </div>
          </section>
        </Show>

        <Show when={tab() === "session"}>
          <section>
            <label class="setting">
              <span title="Empty: the name the agent gives it">Name</span>
              <input
                type="text"
                maxlength={120}
                placeholder={(!summary()?.titleSet && summary()?.title) || "Named by the agent"}
                value={name()}
                onInput={(e) => setName(e.currentTarget.value)}
                onBlur={saveName}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setName(summary()?.titleSet ? (summary()?.title ?? "") : "");
                    e.currentTarget.blur();
                  }
                }}
              />
            </label>
            <label class="setting">
              <span title="Notifications for this session, when it isn't on your screen">Notify me</span>
              <select value={summary()?.notify ?? "all"} onChange={(e) => void update({ notify: e.currentTarget.value as SessionNotify })}>
                <For each={NOTIFY}>{(n) => <option value={n.id}>{n.label}</option>}</For>
              </select>
            </label>
          </section>

          <section>
            <h3>Where it works</h3>
            <div class="setting">
              <span>{summary()?.workspace ? "Project" : "Folder"}</span>
              <span class="small muted setting-value" title={summary()?.workspace?.repo ?? summary()?.cwd}>
                {summary()?.workspace?.repo ?? summary()?.cwd}
              </span>
            </div>
            <Show when={summary()?.workspace}>
              {(ws) => (
                <div class="setting">
                  <span title="This session works in a git worktree, on its own branch">Branch</span>
                  <span class="small muted setting-value">
                    {ws().branch} <span>from {ws().base}</span>
                    {ws().finished ? ` · ${ws().finished!.action === "discard" ? "discarded" : ws().finished!.action === "keep" ? "kept" : "merged"}` : ""}
                  </span>
                </div>
              )}
            </Show>
          </section>

          <section>
            <h3>Close or delete</h3>
            <p class="small muted">
              Closing moves it to history, where you can reopen it. Deleting removes its conversation and screenshots; work
              on its branch stays on the branch.
            </p>
            <div class="setting-actions">
              <Show when={summary()?.live}>
                <button class="btn small" disabled={busy() || summary()?.running} title={summary()?.running ? "Stop the agent first" : undefined} onClick={() => void close()}>
                  <Icon name="x" size={15} /> Close session
                </button>
              </Show>
              <button class="btn small danger" disabled={busy() || summary()?.running} title={summary()?.running ? "Stop the agent first" : undefined} onClick={() => void remove()}>
                <Icon name="trash" size={15} /> Delete session
              </button>
            </div>
          </section>
        </Show>
        </div>
      </div>
    </div>
  );
}
