// Dictation: the microphone, resampled to 16 kHz mono, streamed to the gateway, which runs
// TinyASR and sends back text as it's recognized.
import { voiceStream, type VoiceMessage } from "./store.ts";

/** Runs in the audio thread: hands each block of microphone samples to the page. */
const WORKLET = `
registerProcessor("mobivibe-capture", class extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) this.port.postMessage(channel.slice(0));
    return true;
  }
});`;

const RATE = 16_000;
/** Samples per message to the gateway: 100 ms. */
const PIECE = 1600;

export interface DictationHandlers {
  /** Text so far: `text` won't change, `partial` may. */
  onText(text: string, partial: string): void;
  onStatus(status: "starting" | "downloading" | "loading" | "listening", progress?: number): void;
  /** The final text, after stop(). */
  onDone(text: string): void;
  onError(message: string): void;
}

export interface Dictation {
  /** Stop listening and wait for the final text (onDone). */
  stop(): void;
  /** Stop and throw the text away. */
  cancel(): void;
}

export function dictationSupported(): boolean {
  return Boolean(navigator.mediaDevices?.getUserMedia) && typeof AudioWorkletNode !== "undefined" && window.isSecureContext;
}

export async function startDictation(handlers: DictationHandlers): Promise<Dictation> {
  if (!dictationSupported()) {
    throw new Error(window.isSecureContext ? "This browser can't record audio." : "Dictation needs HTTPS (or localhost).");
  }
  handlers.onStatus("starting");
  const media = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const context = new AudioContext();
  const workletUrl = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
  try {
    await context.audioWorklet.addModule(workletUrl);
  } finally {
    URL.revokeObjectURL(workletUrl);
  }

  let finished = false;
  const release = () => {
    node.port.onmessage = null;
    source.disconnect();
    node.disconnect();
    for (const track of media.getTracks()) track.stop();
    void context.close();
  };

  const stream = voiceStream((message: VoiceMessage) => {
    if (message.type === "voice_status") handlers.onStatus(message.status, message.progress);
    else if (message.type === "voice_error") {
      if (!finished) release();
      finished = true;
      handlers.onError(message.message);
    } else if (message.done) handlers.onDone(message.text);
    else handlers.onText(message.text, message.partial);
  });

  const source = context.createMediaStreamSource(media);
  const node = new AudioWorkletNode(context, "mobivibe-capture");
  const resample = resampler(context.sampleRate);
  let pending = new Int16Array(PIECE);
  let filled = 0;
  node.port.onmessage = (event: MessageEvent<Float32Array>) => {
    for (const sample of resample(event.data)) {
      pending[filled++] = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
      if (filled === PIECE) {
        stream.audio(toBase64(pending));
        pending = new Int16Array(PIECE);
        filled = 0;
      }
    }
  };
  source.connect(node);
  // Some browsers only run a worklet that leads somewhere; it outputs silence.
  node.connect(context.destination);

  return {
    stop() {
      if (finished) return;
      finished = true;
      if (filled) stream.audio(toBase64(pending.subarray(0, filled)));
      release();
      stream.stop();
    },
    cancel() {
      if (finished) return;
      finished = true;
      release();
      stream.cancel();
    },
  };
}

/**
 * From the device's rate (usually 48 kHz) to 16 kHz by averaging each output sample's span of
 * input: a box filter, which also keeps high frequencies from folding into the speech band.
 */
function resampler(from: number): (block: Float32Array) => Float32Array {
  const step = from / RATE;
  let sum = 0;
  let count = 0;
  let span = 0; // input samples since the last output
  return (block) => {
    const out: number[] = [];
    for (const x of block) {
      sum += x;
      count++;
      span += 1;
      while (span >= step) {
        out.push(sum / count);
        span -= step;
        if (span < step) {
          sum = 0;
          count = 0;
        }
      }
    }
    return Float32Array.from(out);
  };
}

function toBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
