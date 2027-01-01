import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { api } from "../lib/api.ts";
import { connection, showError } from "../lib/store.ts";
import { formatBytes } from "../lib/util.ts";
import type { FileContent, FileListing } from "../../../shared/protocol.ts";
import { Markdown } from "./Markdown.tsx";
import { Icon } from "./Icon.tsx";

/** Browse and read the files in the session's folder. */
export function FilesPanel(props: { sessionId: string }) {
  const [listing, setListing] = createSignal<FileListing | null>(null);
  const [file, setFile] = createSignal<FileContent | null>(null);
  const [rendered, setRendered] = createSignal(true);
  const [filter, setFilter] = createSignal("");

  async function openDir(path: string) {
    try {
      setListing(await api.files(connection(), props.sessionId, path));
      setFilter("");
    } catch (error) {
      showError(error);
    }
  }

  async function openFile(path: string) {
    try {
      setFile(await api.file(connection(), props.sessionId, path));
    } catch (error) {
      showError(error);
    }
  }

  onSettled(() => {
    void openDir("");
  });

  const crumbs = createMemo(() => {
    const parts = (listing()?.path ?? "").split("/").filter(Boolean);
    return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join("/") }));
  });
  const entries = createMemo(() => {
    const q = filter().toLowerCase();
    return (listing()?.entries ?? []).filter((e) => e.name.toLowerCase().includes(q));
  });
  const join = (name: string) => (listing()?.path ? `${listing()!.path}/${name}` : name);

  return (
    <div class="panel files">
      <Show
        when={file()}
        fallback={
          <>
            <div class="crumbs">
              <button class="crumb" onClick={() => openDir("")} aria-label="Project folder">
                <Icon name="home" size={15} />
              </button>
              <For each={crumbs()}>
                {(c) => (
                  <>
                    <span class="muted">/</span>
                    <button class="crumb" onClick={() => openDir(c.path)}>
                      {c.name}
                    </button>
                  </>
                )}
              </For>
            </div>
            <input class="list-filter" placeholder="Filter" value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} />
            <div class="file-list">
              <For each={entries()} fallback={<div class="empty small">{listing() ? "Empty folder" : "Loading…"}</div>}>
                {(entry) => (
                  <button
                    class="file-row"
                    onClick={() => (entry.type === "dir" ? openDir(join(entry.name)) : openFile(join(entry.name)))}
                  >
                    <span class={["file-icon", entry.type]}><Icon name={entry.type === "dir" ? "folder" : "file"} size={16} /></span>
                    <span class="file-name">{entry.name}</span>
                    <Show when={entry.type === "file"}>
                      <span class="muted small">{formatBytes(entry.size)}</span>
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </>
        }
      >
        {(f) => (
          <div class="viewer">
            <div class="viewer-head">
              <button class="icon-btn" aria-label="Back to folder" onClick={() => setFile(null)}>
                <Icon name="chevron-left" size={20} />
              </button>
              <code class="viewer-path">{f().path}</code>
              <Show when={f().path.endsWith(".md") && f().text !== null}>
                <button class="btn small" onClick={() => setRendered((r) => !r)}>
                  {rendered() ? "Source" : "Rendered"}
                </button>
              </Show>
              <button class="icon-btn" aria-label="Reload" onClick={() => openFile(f().path)}>
                <Icon name="refresh" size={17} />
              </button>
            </div>
            <Show
              when={f().text !== null ? f().text : null}
              fallback={
                <div class="empty">
                  {f().reason === "binary" ? "Binary file" : "Too large to show"} · {formatBytes(f().size)}
                </div>
              }
            >
              {(text) => (
                <Show when={f().path.endsWith(".md") && rendered()} fallback={<CodeView text={text()} />}>
                  <div class="viewer-md">
                    <Markdown text={text()} />
                  </div>
                </Show>
              )}
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}

function CodeView(props: { text: string }) {
  const lines = createMemo(() => props.text.split("\n"));
  return (
    <div class="code">
      <For each={lines()}>
        {(line, i) => (
          <div class="code-line">
            <span class="ln">{i() + 1}</span>
            {line}
          </div>
        )}
      </For>
    </div>
  );
}
