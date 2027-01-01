import { createSignal, For, Match, Show, Switch } from "solid-js";
import type { ToolCallContent } from "@agentclientprotocol/sdk";
import type { Item } from "../lib/transcript.ts";
import { blockText } from "../lib/transcript.ts";
import { DiffView } from "./DiffView.tsx";
import { Icon, type IconName } from "./Icon.tsx";

type ToolItem = Extract<Item, { kind: "tool" }>;

const ICONS: Record<string, IconName> = {
  read: "book",
  edit: "pencil",
  delete: "trash",
  move: "move",
  search: "search",
  execute: "terminal",
  think: "lightbulb",
  fetch: "globe",
  switch_mode: "shuffle",
  other: "wrench",
};

const STATUS: Record<string, string> = {
  pending: "queued",
  in_progress: "running",
  completed: "done",
  failed: "failed",
};

export function ToolCard(props: { item: ToolItem }) {
  // Edits start open so changes can be reviewed at a glance.
  const [open, setOpen] = createSignal(() => props.item.toolKind === "edit");
  // A diff already names its file; don't list that path again.
  const locations = () => {
    const shown = new Set(props.item.content.flatMap((c) => (c.type === "diff" ? [c.path] : [])));
    return props.item.locations.filter((loc) => !shown.has(loc.path));
  };
  const hasBody = () =>
    props.item.content.length > 0 || props.item.locations.length > 0 || props.item.rawInput !== undefined;

  return (
    <div class={["tool", `st-${props.item.status}`]}>
      <button class="tool-head" disabled={!hasBody()} onClick={() => setOpen((o) => !o)}>
        <span class="tool-icon"><Icon name={ICONS[props.item.toolKind ?? "other"] ?? "wrench"} size={15} /></span>
        <span class="tool-title">{props.item.title}</span>
        <span class={["chip", `st-${props.item.status}`]}>{STATUS[props.item.status] ?? props.item.status}</span>
      </button>
      <Show when={open() && hasBody()}>
        <div class="tool-body">
          <For each={locations()}>
            {(loc) => (
              <div class="tool-loc">
                {loc.path}
                {loc.line != null ? `:${loc.line}` : ""}
              </div>
            )}
          </For>
          <For each={props.item.content}>{(content) => <ToolContent content={content} />}</For>
          <Show when={props.item.content.length === 0 && props.item.rawInput !== undefined}>
            <pre class="tool-raw">{JSON.stringify(props.item.rawInput, null, 2)}</pre>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function ToolContent(props: { content: ToolCallContent }) {
  return (
    <Switch>
      <Match when={props.content.type === "diff" ? props.content : null}>
        {(diff) => <DiffView path={diff().path} oldText={diff().oldText} newText={diff().newText} />}
      </Match>
      <Match when={props.content.type === "content" ? props.content : null}>
        {(c) => <pre class="tool-out">{blockText(c().content)}</pre>}
      </Match>
      <Match when={props.content.type === "terminal"}>
        <div class="tool-note">Terminal output is not shown yet.</div>
      </Match>
    </Switch>
  );
}
