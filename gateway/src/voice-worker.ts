// Runs TinyASR (WebAssembly) off the main thread: recognition takes tens of milliseconds per
// piece of audio, which would stall every WebSocket if it ran on the event loop.
import { parentPort } from "node:worker_threads";

export type WorkerRequest =
  | { type: "init"; wasm: Uint8Array; asr: Uint8Array; vad: Uint8Array }
  | { type: "start"; id: string; lang: string }
  | { type: "push"; id: string; pcm: Float32Array }
  | { type: "finish"; id: string }
  | { type: "cancel"; id: string };

export type WorkerReply =
  | { type: "ready"; langs: string[] }
  | { type: "events"; id: string; events: AsrEvent[]; done: boolean }
  | { type: "error"; id: string | null; message: string };

export interface AsrWord {
  text: string;
  join?: boolean;
}
export type AsrEvent =
  | { type: "commit"; words: AsrWord[] }
  | { type: "replace"; words: AsrWord[] }
  | { type: "partial"; open: AsrWord[]; tail: AsrWord[] }
  | { type: "eou"; at: number; p: number };

interface Exports {
  memory: WebAssembly.Memory;
  tinyasr_alloc(size: number): number;
  tinyasr_dealloc(pointer: number, size: number): void;
  tinyasr_clock(): number;
  tinyasr_load(asr: number, asrLen: number, vad: number, vadLen: number, err: number, errLen: number): number;
  tinyasr_lang_count(models: number): number;
  tinyasr_lang(models: number, i: number): number;
  tinyasr_session_new(models: number, lang: number, clock: number, beam: number, lowCpu: number, err: number, errLen: number): number;
  tinyasr_session_push(session: number, pcm: number, n: number): number;
  tinyasr_session_finish(session: number): number;
  tinyasr_session_free(session: number): void;
}

const port = parentPort!;
let x: Exports | null = null;
let models = 0;
const sessions = new Map<string, number>();

const bytes = () => new Uint8Array(x!.memory.buffer);
function str(pointer: number): string | null {
  if (!pointer) return null;
  const memory = bytes();
  let end = pointer;
  while (memory[end]) end++;
  return new TextDecoder().decode(memory.slice(pointer, end));
}
function put(data: Uint8Array): [number, number] {
  const pointer = x!.tinyasr_alloc(data.length);
  bytes().set(data, pointer);
  return [pointer, data.length];
}
function reply(message: WorkerReply): void {
  port.postMessage(message);
}

port.on("message", (message: WorkerRequest) => {
  try {
    handle(message);
  } catch (error) {
    reply({ type: "error", id: "id" in message ? message.id : null, message: (error as Error).message });
  }
});

function handle(message: WorkerRequest): void {
  switch (message.type) {
    case "init": {
      const instance = new WebAssembly.Instance(new WebAssembly.Module(message.wasm), {
        env: { now: () => performance.now() / 1000 },
      });
      x = instance.exports as unknown as Exports;
      const asr = put(message.asr);
      const vad = put(message.vad);
      const err = x.tinyasr_alloc(512);
      bytes()[err] = 0;
      models = x.tinyasr_load(asr[0], asr[1], vad[0], vad[1], err, 512);
      const why = str(err);
      x.tinyasr_dealloc(asr[0], asr[1]);
      x.tinyasr_dealloc(vad[0], vad[1]);
      x.tinyasr_dealloc(err, 512);
      if (!models) throw new Error(`speech model: ${why ?? "failed to load"}`);
      const langs: string[] = [];
      for (let i = 0; i < x.tinyasr_lang_count(models); i++) langs.push(str(x.tinyasr_lang(models, i)) ?? "");
      return reply({ type: "ready", langs });
    }
    case "start": {
      if (!x) throw new Error("speech model not loaded");
      const lang = put(new TextEncoder().encode(message.lang + "\0"));
      const err = x.tinyasr_alloc(512);
      bytes()[err] = 0;
      // Low-CPU mode: about twice as fast here, with the same final text.
      const session = x.tinyasr_session_new(models, lang[0], x.tinyasr_clock(), 0, 1, err, 512);
      const why = str(err);
      x.tinyasr_dealloc(lang[0], lang[1]);
      x.tinyasr_dealloc(err, 512);
      if (!session) throw new Error(why ?? "could not start recognition");
      sessions.set(message.id, session);
      return;
    }
    case "push": {
      const session = sessions.get(message.id);
      if (!session || !x) return;
      const size = message.pcm.length * 4;
      const pointer = x.tinyasr_alloc(size);
      new Float32Array(x.memory.buffer, pointer, message.pcm.length).set(message.pcm);
      const events = str(x.tinyasr_session_push(session, pointer, message.pcm.length));
      x.tinyasr_dealloc(pointer, size);
      const parsed = JSON.parse(events ?? "[]") as AsrEvent[];
      if (parsed.length) reply({ type: "events", id: message.id, events: parsed, done: false });
      return;
    }
    case "finish": {
      const session = sessions.get(message.id);
      if (!session || !x) return reply({ type: "events", id: message.id, events: [], done: true });
      const events = JSON.parse(str(x.tinyasr_session_finish(session)) ?? "[]") as AsrEvent[];
      x.tinyasr_session_free(session);
      sessions.delete(message.id);
      return reply({ type: "events", id: message.id, events, done: true });
    }
    case "cancel": {
      const session = sessions.get(message.id);
      if (session && x) x.tinyasr_session_free(session);
      sessions.delete(message.id);
      return;
    }
  }
}
