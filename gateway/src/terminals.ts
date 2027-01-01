// One shell per session, in the session's folder. Terminals outlive the
// clients that open them: a phone that reconnects gets recent output replayed.
import { spawn, type IPty } from "node-pty";
import type { ServerMessage } from "../../shared/protocol.ts";
import { childEnv } from "./config.ts";
import type { Subscriber } from "./hub.ts";

/** Output kept for replay when a client (re)attaches. */
const SCROLLBACK_CHARS = 256 * 1024;

interface Terminal {
  pty: IPty;
  scrollback: string;
  subscribers: Set<Subscriber>;
}

export class Terminals {
  private readonly terminals = new Map<string, Terminal>();

  /** Attach to a terminal, starting `command` (default: a login shell) if it isn't running. */
  open(
    sub: Subscriber,
    sessionId: string,
    cwd: string,
    cols: number,
    rows: number,
    command?: string[],
    onExit?: (code: number) => void,
  ): void {
    let term = this.terminals.get(sessionId);
    if (!term) {
      const [file, ...args] = command ?? [process.env.SHELL || "/bin/bash", "-l"];
      const pty = spawn(file!, args, {
        name: "xterm-256color",
        cols: clamp(cols, 20, 500),
        rows: clamp(rows, 5, 200),
        cwd,
        env: childEnv({ TERM: "xterm-256color", COLORTERM: "truecolor" }),
      });
      const created: Terminal = { pty, scrollback: "", subscribers: new Set() };
      term = created;
      this.terminals.set(sessionId, created);
      pty.onData((data) => {
        created.scrollback = (created.scrollback + data).slice(-SCROLLBACK_CHARS);
        this.send(created, { type: "term_output", sessionId, data });
      });
      pty.onExit(({ exitCode }) => {
        this.send(created, { type: "term_exit", sessionId, code: exitCode });
        if (this.terminals.get(sessionId) === created) this.terminals.delete(sessionId);
        onExit?.(exitCode);
      });
    } else {
      term.pty.resize(clamp(cols, 20, 500), clamp(rows, 5, 200));
    }
    term.subscribers.add(sub);
    if (term.scrollback) sub.send({ type: "term_output", sessionId, data: term.scrollback, replay: true });
  }

  input(sessionId: string, data: string): void {
    this.terminals.get(sessionId)?.pty.write(data);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    this.terminals.get(sessionId)?.pty.resize(clamp(cols, 20, 500), clamp(rows, 5, 200));
  }

  close(sessionId: string): void {
    this.terminals.get(sessionId)?.pty.kill();
  }

  /** A client went away: stop sending to it, but keep the shells running. */
  detach(sub: Subscriber): void {
    for (const term of this.terminals.values()) term.subscribers.delete(sub);
  }

  shutdown(): void {
    for (const term of this.terminals.values()) term.pty.kill();
  }

  private send(term: Terminal, message: ServerMessage): void {
    for (const sub of term.subscribers) sub.send(message);
  }
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(n) || min));
}
