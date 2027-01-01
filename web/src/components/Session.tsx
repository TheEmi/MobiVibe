import { createEffect, createMemo, createSignal, For, lazy, Match, Show, Switch } from "solid-js";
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
import type { ApprovalPolicy } from "../../../shared/protocol.ts";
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
            <Icon name="sliders" size={18} />
          </button>
        </Show>
      </header>

      <Show when={settingsOpen()}>
        <SettingsMenu sessionId={props.sessionId} onClose={() => setSettingsOpen(false)} />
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

/** Model, thinking level, mode: whatever settings the harness offers, as it describes them. */
function SettingsMenu(props: { sessionId: string; onClose: () => void }) {
  const view = createMemo(() => state.views[props.sessionId]);
  const options = createMemo(() => view()?.configOptions ?? []);
  // Harnesses that expose modes as a config option too (omp does) shouldn't show it twice.
  const showModes = createMemo(() => {
    const modes = view()?.modes;
    return modes && !options().some((o) => o.category === "mode" || o.id === "mode") ? modes : null;
  });

  const summary = createMemo(() => state.sessions.find((s) => s.sessionId === props.sessionId));

  return (
    <div class="settings" onKeyDown={(e) => e.key === "Escape" && props.onClose()}>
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
      <Show when={summary()?.live}>
        <div class="setting-actions">
          <button
            class="btn small"
            disabled={summary()?.running}
            title={summary()?.running ? "Stop the agent first" : "Moves it to history, where you can reopen it"}
            onClick={() =>
              void api.closeSession(connection(), props.sessionId).then(({ deleted }) => {
                props.onClose();
                if (deleted) openSessionView(null);
              }, showError)
            }
          >
            <Icon name="x" size={15} /> Close session
          </button>
        </div>
      </Show>
    </div>
  );
}
