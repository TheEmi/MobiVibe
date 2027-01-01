import { createSignal, For, onSettled, Show } from "solid-js";
import { api } from "../lib/api.ts";
import { connection } from "../lib/store.ts";
import type { Capture } from "../../../shared/protocol.ts";
import { Icon } from "./Icon.tsx";

/** A screenshot or video an agent took of the app, with the steps it ran and what went wrong. */
export function CaptureCard(props: { sessionId: string; capture: Capture }) {
  const c = () => props.capture;
  const main = () => c().files[0];
  const isVideo = () => /\.(mp4|webm)$/.test(main() ?? "");
  const [src, setSrc] = createSignal<string | null>(null);
  const [extra, setExtra] = createSignal<string[]>([]);
  const [poster, setPoster] = createSignal<string | undefined>(undefined);
  const [failed, setFailed] = createSignal(false);
  const failedStep = () => c().steps.find((s) => !s.ok);

  onSettled(() => {
    const urls: string[] = [];
    const load = async () => {
      try {
        if (!main()) return;
        const url = await api.captureFile(connection(), props.sessionId, main()!);
        urls.push(url);
        // A video's cover is the run's final screenshot.
        const cover = isVideo() ? c().files.find((f) => /^[^-]+-[^-]+\.png$/.test(f)) : undefined;
        if (cover) {
          const p = await api.captureFile(connection(), props.sessionId, cover).catch(() => undefined);
          if (p) urls.push(p);
          setPoster(p);
        }
        setSrc(url);
        // Shots taken along the way (not the final one, which a video card doesn't need).
        const more = c().files.slice(1).filter((f) => /-\d+\.png$/.test(f));
        const loaded = await Promise.all(more.map((f) => api.captureFile(connection(), props.sessionId, f)));
        urls.push(...loaded);
        setExtra(loaded);
      } catch {
        setFailed(true);
      }
    };
    void load();
    return () => urls.forEach((u) => URL.revokeObjectURL(u));
  });

  return (
    <div class={["capture-card", { failed: !c().passed }]}>
      <div class="capture-head">
        <Icon name={isVideo() ? "video" : "camera"} size={16} />
        <span class="capture-title">{c().title}</span>
        <Show when={c().steps.length > 1}>
          <span class={["capture-result", c().passed ? "ok" : "bad"]}>
            <Icon name={c().passed ? "check" : "x"} size={13} /> {c().passed ? "Passed" : "Failed"}
          </span>
        </Show>
      </div>
      <Show when={!failed()} fallback={<div class="small muted">This capture's files were deleted (old screenshots and videos are cleaned up, see Settings → Agents).</div>}>
        <Show when={src()} fallback={<div class="capture-media loading" />}>
          {(url) =>
            isVideo() ? (
              <video class="capture-media" src={url()} poster={poster()} controls playsinline muted preload="metadata" />
            ) : (
              <a href={url()} target="_blank" rel="noopener">
                <img class="capture-media" src={url()} alt={c().title} />
              </a>
            )
          }
        </Show>
        <Show when={extra().length > 0}>
          <div class="capture-strip">
            <For each={extra()}>
              {(u) => (
                <a href={u} target="_blank" rel="noopener">
                  <img src={u} alt="" />
                </a>
              )}
            </For>
          </div>
        </Show>
      </Show>
      <Show when={failedStep()}>
        {(s) => (
          <div class="capture-fail small">
            {s().step}: {s().note}
          </div>
        )}
      </Show>
      <details class="capture-details small">
        <summary>
          {c().steps.length} step{c().steps.length === 1 ? "" : "s"}
          {c().consoleErrors.length ? ` · ${c().consoleErrors.length} console error${c().consoleErrors.length === 1 ? "" : "s"}` : ""} ·{" "}
          <span class="muted">{c().url}</span>
        </summary>
        <ol class="capture-steps">
          <For each={c().steps}>
            {(s) => (
              <li class={{ bad: !s.ok }}>
                {s.step}
                <Show when={s.note}>
                  <span class="muted"> — {s.note}</span>
                </Show>
              </li>
            )}
          </For>
        </ol>
        <Show when={c().consoleErrors.length > 0}>
          <pre class="capture-errors">{c().consoleErrors.join("\n")}</pre>
        </Show>
      </details>
    </div>
  );
}
