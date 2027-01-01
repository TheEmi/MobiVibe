import { createMemo, For, Show } from "solid-js";
import type { Item } from "../lib/transcript.ts";
import { answerPermission } from "../lib/store.ts";
import { Icon } from "./Icon.tsx";

type PermissionItem = Extract<Item, { kind: "permission" }>;

export function PermissionCard(props: { sessionId: string; item: PermissionItem }) {
  const answered = createMemo(() => {
    const answer = props.item.answer;
    if (answer === undefined) return null;
    if (answer === null) return "Cancelled";
    return props.item.options.find((o) => o.optionId === answer)?.name ?? answer;
  });

  return (
    <Show when={!props.item.auto} fallback={<div class="auto-approved"><Icon name="check" size={14} /> Auto-approved · {props.item.title}</div>}>
    <div class={["perm", { waiting: props.item.answer === undefined }]}>
      <div class="perm-q">
        <span class="perm-label">Permission</span>
        {props.item.title}
      </div>
      <Show when={answered()} fallback={
        <div class="perm-actions">
          <For each={props.item.options}>
            {(option) => (
              <button
                class={["btn", option.kind.startsWith("allow") ? "btn-allow" : "btn-reject"]}
                onClick={() => answerPermission(props.sessionId, props.item.requestId, option.optionId)}
              >
                {option.name}
              </button>
            )}
          </For>
        </div>
      }>
        {(text) => <div class="perm-answer"><Icon name="arrow-right" size={14} /> {text()}</div>}
      </Show>
    </div>
    </Show>
  );
}
