// Dictation with TinyASR (Telegram's on-device speech recognition, Apache-2.0), run by the gateway.
// Clients stream microphone audio over the WebSocket and get text back as it's recognized, so no
// device has to download the model. The gateway downloads it once (~35 MB), on first use.
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Worker } from "node:worker_threads";
import { createGunzip } from "node:zlib";
import type { ServerMessage } from "../../shared/protocol.ts";
import type { Subscriber } from "./hub.ts";
import type { AsrEvent, AsrWord, WorkerReply, WorkerRequest } from "./voice-worker.ts";

// Pinned versions, checked by SHA-256 after download.
const ENGINE_BASE = "https://raw.githubusercontent.com/dkaraush/tinyasr/c2e03f26442ab2e4b9e14c3919a85eede2f86d84/web";
const MODEL_BASE = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models";

interface Download {
  url: string;
  file: string;
  sha256: string;
  gunzip?: boolean;
}

const ENGINES: Download[] = [
  // Relaxed SIMD is ~20% faster; plain SIMD for runtimes without it.
  { url: `${ENGINE_BASE}/tinyasr-relaxed.wasm`, file: "tinyasr-relaxed.wasm", sha256: "02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d" },
  { url: `${ENGINE_BASE}/tinyasr.wasm`, file: "tinyasr.wasm", sha256: "feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7" },
];
const VAD: Download = {
  url: `${MODEL_BASE}/silero_vad.onnx.gz`,
  file: "silero_vad.onnx",
  sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
  gunzip: true,
};
/** Language packs by name. Add others from huggingface.co/TelegramMessenger/TinyASR with their hashes. */
const MODELS: Record<string, Download> = {
  "en-ru-uk": {
    url: `${MODEL_BASE}/en-ru-uk.tzf.gz`,
    file: "en-ru-uk.tzf",
    sha256: "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53",
    gunzip: true,
  },
};

/** Stop listening to a stream after this long, whatever the client does. */
const MAX_STREAM_MS = 10 * 60_000;

interface Stream {
  owner: Subscriber;
  committed: AsrWord[];
  partial: AsrWord[];
  started: boolean;
  /** Stopped before the model was ready: finish as soon as it is. */
  stopping: boolean;
  /** Audio that arrived while the model was loading. */
  backlog: Float32Array[];
  timer: ReturnType<typeof setTimeout>;
}

export interface VoiceOptions {
  /** Language pack, e.g. "en-ru-uk". */
  model: string;
  /** Default language within it, e.g. "en". */
  lang: string;
}

export class Voice {
  private readonly dir: string;
  private readonly options: VoiceOptions;
  private worker: Worker | null = null;
  private loading: Promise<void> | null = null;
  private langs: string[] = [];
  private readonly streams = new Map<string, Stream>();

  constructor(configDir: string, options: VoiceOptions) {
    this.dir = join(configDir, "tinyasr");
    this.options = options;
  }

  start(owner: Subscriber, id: string, lang?: string): void {
    if (this.streams.has(id)) return;
    const stream: Stream = {
      owner,
      committed: [],
      partial: [],
      started: false,
      stopping: false,
      backlog: [],
      timer: setTimeout(() => this.stop(id), MAX_STREAM_MS),
    };
    this.streams.set(id, stream);
    this.ready((status, progress) => owner.send({ type: "voice_status", id, status, progress }))
      .then(() => {
        if (this.streams.get(id) !== stream) return; // cancelled while loading
        const language = lang && this.langs.includes(lang) ? lang : this.options.lang;
        this.post({ type: "start", id, lang: language });
        stream.started = true;
        for (const pcm of stream.backlog) this.post({ type: "push", id, pcm }, [pcm.buffer as ArrayBuffer]);
        stream.backlog = [];
        if (stream.stopping) this.post({ type: "finish", id });
        else owner.send({ type: "voice_status", id, status: "listening" });
      })
      .catch((error: Error) => this.fail(id, error.message));
  }

  /** 16 kHz mono 16-bit PCM, base64. */
  audio(id: string, data: string): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    const raw = Buffer.from(data, "base64");
    const samples = new Int16Array(raw.buffer, raw.byteOffset, raw.length >> 1);
    const pcm = Float32Array.from(samples, (s) => s / 32768);
    if (stream.started) this.post({ type: "push", id, pcm }, [pcm.buffer as ArrayBuffer]);
    else stream.backlog.push(pcm);
  }

  stop(id: string): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    clearTimeout(stream.timer);
    // Before the model is ready (the first time, it downloads), keep the audio and finish later.
    if (stream.started) this.post({ type: "finish", id });
    else stream.stopping = true;
  }

  cancel(id: string): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    clearTimeout(stream.timer);
    this.streams.delete(id);
    if (stream.started) this.post({ type: "cancel", id });
  }

  /** A client went away: drop its streams. */
  detach(owner: Subscriber): void {
    for (const [id, stream] of this.streams) if (stream.owner === owner) this.cancel(id);
  }

  shutdown(): void {
    void this.worker?.terminate();
  }

  // ---- model -------------------------------------------------------------------

  private ready(status: (status: "downloading" | "loading", progress?: number) => void): Promise<void> {
    this.loading ??= this.load(status).catch((error: unknown) => {
      this.loading = null; // try again next time
      throw error;
    });
    return this.loading;
  }

  private async load(status: (status: "downloading" | "loading", progress?: number) => void): Promise<void> {
    const model = MODELS[this.options.model];
    if (!model) throw new Error(`Unknown speech model "${this.options.model}". Known: ${Object.keys(MODELS).join(", ")}`);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });

    let engine = ENGINES[0]!;
    const missing = [engine, VAD, model].filter((d) => !existsSync(join(this.dir, d.file)));
    if (missing.length) {
      status("downloading", 0);
      let done = 0;
      for (const download of missing) {
        await this.download(download, (fraction) => status("downloading", (done + fraction) / missing.length));
        done++;
      }
    }
    status("loading");
    let wasm = await readFile(join(this.dir, engine.file));
    if (!WebAssembly.validate(wasm)) {
      engine = ENGINES[1]!;
      if (!existsSync(join(this.dir, engine.file))) await this.download(engine, () => {});
      wasm = await readFile(join(this.dir, engine.file));
    }
    const [asr, vad] = await Promise.all([readFile(join(this.dir, model.file)), readFile(join(this.dir, VAD.file))]);

    const worker = new Worker(new URL("./voice-worker.ts", import.meta.url));
    await new Promise<void>((resolve, reject) => {
      const onReady = (reply: WorkerReply) => {
        if (reply.type === "ready") {
          this.langs = reply.langs;
          worker.off("message", onReady);
          resolve();
        } else if (reply.type === "error") reject(new Error(reply.message));
      };
      worker.on("message", onReady);
      worker.once("error", reject);
      worker.postMessage({ type: "init", wasm, asr, vad } satisfies WorkerRequest);
    });
    worker.on("message", (reply: WorkerReply) => this.onReply(reply));
    worker.on("error", (error) => {
      console.error(`speech recognition stopped: ${error.message}`);
      for (const id of this.streams.keys()) this.fail(id, "Speech recognition stopped. Try again.");
      this.worker = null;
      this.loading = null;
    });
    this.worker = worker;
  }

  /** Download, check the hash of what was downloaded, unpack if gzipped. */
  private async download(d: Download, progress: (fraction: number) => void): Promise<void> {
    const response = await fetch(d.url, { redirect: "follow" });
    if (!response.ok || !response.body) throw new Error(`Downloading ${d.file}: HTTP ${response.status}`);
    const total = Number(response.headers.get("content-length")) || 0;
    let received = 0;
    const hash = createHash("sha256");
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        hash.update(chunk);
        if (total) progress(Math.min(received / total, 1));
        callback(null, chunk);
      },
    });
    const part = join(this.dir, `${d.file}.part`);
    try {
      await pipeline(
        Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
        meter,
        ...(d.gunzip ? [createGunzip()] : []),
        createWriteStream(part, { mode: 0o600 }),
      );
      const sha = hash.digest("hex");
      if (sha !== d.sha256) throw new Error(`${d.file} doesn't match its pinned SHA-256 (got ${sha})`);
      await rename(part, join(this.dir, d.file));
    } catch (error) {
      await rm(part, { force: true });
      throw error;
    }
  }

  // ---- recognition -------------------------------------------------------------

  private post(message: WorkerRequest, transfer: ArrayBuffer[] = []): void {
    this.worker?.postMessage(message, transfer);
  }

  private onReply(reply: WorkerReply): void {
    if (reply.type === "error") {
      if (reply.id) this.fail(reply.id, reply.message);
      else console.error(`speech recognition: ${reply.message}`);
      return;
    }
    if (reply.type !== "events") return;
    const stream = this.streams.get(reply.id);
    if (!stream) return;
    for (const event of reply.events) apply(stream, event);
    if (reply.done) {
      this.streams.delete(reply.id);
      clearTimeout(stream.timer);
      stream.partial = [];
    }
    const message: ServerMessage = {
      type: "voice_text",
      id: reply.id,
      text: joinWords(stream.committed),
      partial: joinWords(stream.partial),
      done: reply.done,
    };
    stream.owner.send(message);
  }

  private fail(id: string, message: string): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    this.cancel(id);
    stream.owner.send({ type: "voice_error", id, message });
  }
}

function apply(stream: Stream, event: AsrEvent): void {
  switch (event.type) {
    case "commit":
      stream.committed.push(...event.words);
      stream.partial = [];
      return;
    case "replace":
      stream.committed = [...event.words];
      return;
    case "partial":
      stream.partial = [...event.open, ...event.tail];
      return;
  }
}

/** Words to text: spaces between words, except where the model joins them (line breaks). */
function joinWords(words: AsrWord[]): string {
  let text = "";
  for (const word of words) text += text && !word.join ? ` ${word.text}` : word.text;
  return text;
}
