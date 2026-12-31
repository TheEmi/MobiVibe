import { createMemo, For } from "solid-js";

type Line = { kind: "add" | "del" | "same" | "hunk" | "meta"; text: string };

/** Show `git diff` output with colored lines. */
export function UnifiedDiff(props: { diff: string }) {
  const lines = createMemo<Line[]>(() =>
    props.diff
      .replace(/\n$/, "")
      .split("\n")
      // The file header repeats what the panel already shows.
      .filter((l) => !/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to) )/.test(l))
      .map((text) => ({
        kind: text.startsWith("@@") ? "hunk" : text.startsWith("+") ? "add" : text.startsWith("-") ? "del" : text.startsWith("\\") ? "meta" : "same",
        text,
      })),
  );
  return (
    <div class="diff-body unified">
      <For each={lines()} fallback={<div class="empty small">No changes</div>}>
        {(line) => <div class={["dl", line.kind === "hunk" ? "skip" : line.kind]}>{line.text || " "}</div>}
      </For>
    </div>
  );
}
