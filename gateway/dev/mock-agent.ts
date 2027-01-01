// A fake ACP agent for developing and demoing the UI without a model or tokens.
// It streams thinking and text, runs a fake read and an edit that asks for
// permission, and keeps a plan. Enable it with MOBIVIBE_MOCK=1.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type SessionConfigOption,
  type SessionModeState,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

interface MockSession {
  config: { model: string; thinking: string };
  mode: string;
  cwd: string;
  title: string | null;
  updatedAt: string;
  history: SessionUpdate[];
  abort: AbortController | null;
}

const sessions = new Map<string, MockSession>();

// MOCK_AGENT_STATE=<file> keeps sessions across restarts, as real harnesses do, for testing reopen.
const stateFile = process.env.MOCK_AGENT_STATE;
if (stateFile && existsSync(stateFile)) {
  for (const [id, saved] of Object.entries(JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, MockSession>)) {
    sessions.set(id, { ...saved, abort: null });
  }
}
let saveTimer: ReturnType<typeof setTimeout> | undefined;
function saveState(): void {
  if (!stateFile) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const plain = Object.fromEntries([...sessions].map(([id, { abort: _abort, ...rest }]) => [id, rest]));
    writeFileSync(stateFile, JSON.stringify(plain));
  }, 50);
}

const MODELS = [
  { value: "mock-fast", name: "Mock Fast" },
  { value: "mock-smart", name: "Mock Smart" },
];

function configOptions(s: MockSession): SessionConfigOption[] {
  return [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: s.config.model, options: MODELS },
    {
      id: "thinking",
      name: "Thinking",
      category: "thought_level",
      type: "select",
      currentValue: s.config.thinking,
      options: [
        { value: "off", name: "Off" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

function modes(s: MockSession): SessionModeState {
  return {
    currentModeId: s.mode,
    availableModes: [
      { id: "default", name: "Default" },
      { id: "plan", name: "Plan", description: "Read-only planning" },
    ],
  };
}
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

const app = agent({ name: "mock" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: "mock", version: "0.1.0" },
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { list: {} },
      promptCapabilities: { image: true, embeddedContext: true },
    },
    authMethods: [],
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    const sessionId = randomUUID();
    const session: MockSession = {
      config: { model: "mock-fast", thinking: "off" },
      mode: "default",
      cwd: params.cwd,
      title: null,
      updatedAt: new Date().toISOString(),
      history: [],
      abort: null,
    };
    sessions.set(sessionId, session);
    saveState();
    return { sessionId, configOptions: configOptions(session), modes: modes(session) };
  })
  .onRequest(methods.agent.session.list, ({ params }) => ({
    sessions: [...sessions.entries()]
      .filter(([, s]) => !params.cwd || s.cwd === params.cwd)
      .map(([sessionId, s]) => ({ sessionId, cwd: s.cwd, title: s.title, updatedAt: s.updatedAt })),
  }))
  .onRequest(methods.agent.session.load, async ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error("No such session");
    for (const update of session.history) await client.notify(methods.client.session.update, { sessionId: params.sessionId, update });
    return { configOptions: configOptions(session), modes: modes(session) };
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error("No such session");
    if (params.configId === "model" || params.configId === "thinking") session.config[params.configId] = String(params.value);
    return { configOptions: configOptions(session) };
  })
  .onRequest(methods.agent.session.setMode, ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error("No such session");
    session.mode = params.modeId;
    return {};
  })
  .onNotification(methods.agent.session.cancel, ({ params }) => sessions.get(params.sessionId)?.abort?.abort())
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const { sessionId } = params;
    const session = sessions.get(sessionId);
    if (!session) throw new Error("No such session");
    const abort = new AbortController();
    session.abort = abort;
    const signal = abort.signal;
    const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
    const extras = params.prompt.filter((b) => b.type !== "text");
    const attached = extras.map((b) => (b.type === "image" ? `an image (${b.mimeType})` : b.type === "resource" ? b.resource.uri.split("/").pop() : b.type));
    session.history.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });

    const emit = async (update: SessionUpdate) => {
      session.history.push(update);
      saveState();
      session.updatedAt = new Date().toISOString();
      await client.notify(methods.client.session.update, { sessionId, update });
    };
    const stream = async (kind: "agent_message_chunk" | "agent_thought_chunk", message: string, delay = 25) => {
      const messageId = randomUUID();
      for (const word of message.split(/(?<= )/)) {
        if (signal.aborted) return;
        await emit({ sessionUpdate: kind, messageId, content: { type: "text", text: word } });
        await sleep(delay, signal);
      }
    };
    const stopped = () => (signal.aborted ? { stopReason: "cancelled" as const } : null);

    if (!session.title) {
      session.title = text.slice(0, 40);
      await emit({ sessionUpdate: "session_info_update", title: session.title });
    }
    await stream(
      "agent_thought_chunk",
      `The user asked: "${text}"${attached.length ? ` and attached ${attached.join(", ")}` : ""}. Model: ${session.config.model}, mode: ${session.mode}. I'll look at the project, then make a small change.`,
      15,
    );
    await emit({
      sessionUpdate: "plan",
      entries: [
        { content: "Read the README", priority: "high", status: "in_progress" },
        { content: "Update the greeting", priority: "high", status: "pending" },
        { content: "Summarize the change", priority: "low", status: "pending" },
      ],
    });
    if (stopped()) return stopped()!;

    const readId = randomUUID();
    await emit({ sessionUpdate: "tool_call", toolCallId: readId, title: "Read README.md", kind: "read", status: "in_progress", locations: [{ path: `${session.cwd}/README.md` }] });
    await sleep(500, signal);
    await emit({ sessionUpdate: "tool_call_update", toolCallId: readId, status: "completed", content: [{ type: "content", content: { type: "text", text: "# Demo\n\nHello world.\n" } }] });

    const editId = randomUUID();
    const diff = {
      type: "diff" as const,
      path: `${session.cwd}/src/greet.ts`,
      oldText: 'export function greet(name: string) {\n  return "Hello " + name;\n}\n',
      newText: 'export function greet(name: string, excited = false) {\n  const text = `Hello, ${name}`;\n  return excited ? `${text}!` : text;\n}\n',
    };
    await emit({ sessionUpdate: "tool_call", toolCallId: editId, title: "Edit src/greet.ts", kind: "edit", status: "pending", content: [diff], locations: [{ path: diff.path }] });
    await emit({
      sessionUpdate: "plan",
      entries: [
        { content: "Read the README", priority: "high", status: "completed" },
        { content: "Update the greeting", priority: "high", status: "in_progress" },
        { content: "Summarize the change", priority: "low", status: "pending" },
      ],
    });

    const permission = await client.request(methods.client.session.requestPermission, {
      sessionId,
      toolCall: { toolCallId: editId, title: "Edit src/greet.ts", kind: "edit" },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "always", name: "Always allow edits", kind: "allow_always" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    if (stopped()) return stopped()!;
    const allowed = permission.outcome.outcome === "selected" && permission.outcome.optionId !== "reject";
    // MOCK_AGENT_WRITES=1 makes the edit real, for testing checkpoints. Off by default: the mock
    // must not write into whatever folder a demo session uses.
    if (allowed && process.env.MOCK_AGENT_WRITES === "1") {
      const target = diff.path;
      const existing = await readFile(target, "utf8").catch(() => null);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, existing === diff.newText ? `${diff.newText}// again\n` : diff.newText);
    }
    await emit({ sessionUpdate: "tool_call_update", toolCallId: editId, status: allowed ? "completed" : "failed" });
    await emit({
      sessionUpdate: "plan",
      entries: [
        { content: "Read the README", priority: "high", status: "completed" },
        { content: "Update the greeting", priority: "high", status: allowed ? "completed" : "pending" },
        { content: "Summarize the change", priority: "low", status: "completed" },
      ],
    });
    await emit({ sessionUpdate: "usage_update", used: 12_400 + session.history.length * 50, size: 200_000, cost: { amount: 0.03, currency: "USD" } });
    await stream(
      "agent_message_chunk",
      allowed
        ? "Done. I changed `greet` in **src/greet.ts**:\n\n- it now takes an optional `excited` flag\n- it uses a template string\n\n```ts\ngreet(\"Ada\", true) // \"Hello, Ada!\"\n```\n"
        : "Okay, I left **src/greet.ts** unchanged. Tell me what you'd like instead.",
    );
    session.abort = null;
    // Tokens the turn used, as real harnesses report them (an unstable ACP field).
    return stopped() ?? ({ stopReason: "end_turn", usage: { inputTokens: 1840, outputTokens: 420, totalTokens: 14660, cachedReadTokens: 12400 } } as { stopReason: "end_turn" });
  });

app.connect(
  ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ),
);
