import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { attachTerminal, terminal as term } from "../lib/store.ts";
import { Icon, type IconName } from "./Icon.tsx";

const touch = window.matchMedia("(pointer: coarse)").matches;

/** Keys phone keyboards lack. */
const EXTRA_KEYS: { label: string; icon?: IconName; data: string }[] = [
  { label: "Esc", data: "\x1b" },
  { label: "Tab", data: "\t" },
  { label: "↑", icon: "arrow-up", data: "\x1b[A" },
  { label: "↓", icon: "arrow-down", data: "\x1b[B" },
  { label: "←", icon: "arrow-left", data: "\x1b[D" },
  { label: "→", icon: "arrow-right", data: "\x1b[C" },
  { label: "|", data: "|" },
  { label: "~", data: "~" },
  { label: "/", data: "/" },
  { label: "-", data: "-" },
];

/**
 * A terminal on the server: by default the session folder's shell, which keeps running when you
 * leave. `sessionId` is the terminal's id (a session id, or a sign-in terminal's).
 */
export default function TerminalPanel(props: {
  sessionId: string;
  visible: boolean;
  /** Everything the terminal prints, as it arrives. */
  onOutput?: (data: string) => void;
  /** What the program is called in "… exited" and "New …" (default: shell). */
  what?: string;
}) {
  const what = () => props.what ?? "shell";
  let host: HTMLDivElement | undefined;
  let xterm: Terminal | undefined;
  let fit: FitAddon | undefined;
  let reopen = () => {};
  const [ctrl, setCtrl] = createSignal(false);
  const [exited, setExited] = createSignal<number | null>(null);
  // Read in handlers, which run outside the reactive graph.
  let ctrlDown = false;

  const send = (data: string) => {
    if (ctrlDown && data.length === 1 && /[a-z@[\\\]^_ ]/i.test(data)) {
      // Ctrl+key = the key's code with the top bits cleared (Ctrl+C = 0x03).
      data = String.fromCharCode(data.toUpperCase().charCodeAt(0) & 0x1f);
      ctrlDown = false;
      setCtrl(false);
    }
    term.input(props.sessionId, data);
  };

  const refit = () => {
    if (!xterm || !fit || !host?.offsetWidth) return;
    fit.fit();
    term.resize(props.sessionId, xterm.cols, xterm.rows);
  };

  onSettled(() => {
    const terminal = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, "JetBrains Mono", Menlo, Consolas, monospace',
      fontSize: touch ? 13 : 14,
      scrollback: 5000,
      theme: { background: "#0f1115", foreground: "#e6e8ee", cursor: "#7dd3fc", selectionBackground: "#2a3a4a" },
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(host!);
    xterm = terminal;
    fit = fitAddon;
    fitAddon.fit();

    const input = terminal.onData(send);
    const attached = attachTerminal(
      props.sessionId,
      () => ({ cols: terminal.cols, rows: terminal.rows }),
      (message) => {
        if (message.type === "term_exit") {
          setExited(message.code);
          terminal.write(`\r\n\x1b[2m[${what()} exited with code ${message.code}]\x1b[0m\r\n`);
          return;
        }
        // A replay is the whole recent screen: start clean so it isn't doubled.
        if (message.replay) terminal.reset();
        setExited(null);
        terminal.write(message.data);
        props.onOutput?.(message.data);
      },
    );
    reopen = attached.reopen;
    const observer = new ResizeObserver(() => refit());
    observer.observe(host!);

    return () => {
      observer.disconnect();
      input.dispose();
      attached.detach();
      terminal.dispose();
    };
  });

  // Hidden terminals can't measure themselves: fit again when shown.
  createEffect(
    () => props.visible,
    (visible) => {
      if (visible) requestAnimationFrame(() => {
        refit();
        xterm?.focus();
      });
    },
  );

  const restart = () => {
    setExited(null);
    xterm?.reset();
    reopen(); // the old shell is gone, so this starts a new one
    xterm?.focus();
  };

  return (
    <div class="panel terminal">
      <div class="xterm-host" ref={(el) => (host = el)} />
      <Show when={exited() !== null}>
        <div class="term-exited">
          {what()[0]!.toUpperCase() + what().slice(1)} exited.{" "}
          <button class="btn small" onClick={restart}>
            {props.what ? "Run again" : "New shell"}
          </button>
        </div>
      </Show>
      <Show when={touch}>
        <div class="keybar">
          <button
            class={["key", { on: ctrl() }]}
            onClick={() => {
              ctrlDown = !ctrlDown;
              setCtrl(ctrlDown);
              xterm?.focus();
            }}
          >
            Ctrl
          </button>
          <For each={EXTRA_KEYS}>
            {(key) => (
              <button
                class="key"
                onClick={() => {
                  send(key.data);
                  xterm?.focus();
                }}
              >
                {key.icon ? <Icon name={key.icon} size={16} label={key.label} /> : key.label}
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
