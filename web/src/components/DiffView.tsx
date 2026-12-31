import { createMemo, For } from "solid-js";

type Line = { op: "same" | "add" | "del" | "skip"; text: string };

/** Above this many line pairs, skip the LCS and show old as removed, new as added. */
const MAX_CELLS = 2_000_000;
/** Unchanged lines kept around each change. */
const CONTEXT = 3;

function diffLines(oldText: string, newText: string): Line[] {
  const a = oldText ? oldText.split("\n") : [];
  const b = newText.split("\n");
  let lines: Line[];
  if (a.length * b.length > MAX_CELLS) {
    lines = [...a.map((text) => ({ op: "del" as const, text })), ...b.map((text) => ({ op: "add" as const, text }))];
  } else {
    // Longest common subsequence, filled from the end so we can walk forward.
    const w = b.length + 1;
    const lcs = new Uint32Array((a.length + 1) * w);
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    lines = [];
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) {
        lines.push({ op: "same", text: a[i]! });
        i++;
        j++;
      } else if (i < a.length && (j >= b.length || lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!)) {
        lines.push({ op: "del", text: a[i++]! });
      } else {
        lines.push({ op: "add", text: b[j++]! });
      }
    }
  }
  return collapse(lines);
}

/** Fold long runs of unchanged lines, keeping CONTEXT lines next to each change. */
function collapse(lines: Line[]): Line[] {
  const out: Line[] = [];
  let run: Line[] = [];
  const flushRun = (atStart: boolean, atEnd: boolean) => {
    const keepHead = atStart ? 0 : CONTEXT;
    const keepTail = atEnd ? 0 : CONTEXT;
    if (run.length <= keepHead + keepTail + 1) out.push(...run);
    else {
      out.push(...run.slice(0, keepHead));
      out.push({ op: "skip", text: `${run.length - keepHead - keepTail} unchanged lines` });
      out.push(...run.slice(run.length - keepTail));
    }
    run = [];
  };
  for (const line of lines) {
    if (line.op === "same") run.push(line);
    else {
      if (run.length) flushRun(out.length === 0, false);
      out.push(line);
    }
  }
  if (run.length) flushRun(out.length === 0, true);
  return out;
}

const MARK = { same: " ", add: "+", del: "-", skip: "⋯" } as const;

export function DiffView(props: { path: string; oldText: string | null | undefined; newText: string }) {
  const lines = createMemo(() => diffLines(props.oldText ?? "", props.newText));
  return (
    <div class="diff">
      <div class="diff-path">{props.path}</div>
      <div class="diff-body">
        <For each={lines()}>
          {(line) => (
            <div class={["dl", line.op]}>
              <span class="dl-mark">{MARK[line.op]}</span>
              {line.text}
            </div>
          )}
        </For>
      </div>
    </div>
  );
}
