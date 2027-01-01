import { createEffect, createMemo } from "solid-js";
import { marked } from "marked";
import DOMPurify from "dompurify";

// Agent output and repository files are untrusted: they may carry text planted by whoever
// wrote a file the agent read (prompt injection). So:
// - no inline styles or forms: they could cover or imitate the app's own buttons;
// - no remote images: loading one sends a request the content chose (a way to leak data
//   without asking); they become links instead;
// - links open outside the app.
const CONFIG = {
  FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "option", "iframe", "frame", "object", "embed", "video", "audio", "source", "link", "meta", "svg", "math"],
  FORBID_ATTR: ["style", "class", "id", "srcset", "formaction"],
  RETURN_DOM_FRAGMENT: true as const,
};

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

function render(text: string): DocumentFragment {
  const fragment = DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true }), CONFIG) ?? document.createDocumentFragment();
  for (const img of fragment.querySelectorAll("img")) {
    const src = img.getAttribute("src") ?? "";
    if (/^(data:image\/(png|jpeg|gif|webp);|blob:)/i.test(src)) continue;
    const link = document.createElement("a");
    link.href = src;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    let host = "";
    try {
      host = new URL(src, location.href).host;
    } catch {
      // not a URL
    }
    link.textContent = `🖼 ${img.getAttribute("alt") || "image"}${host ? ` (${host})` : ""}`;
    img.replaceWith(link);
  }
  return fragment;
}

export function Markdown(props: { text: string }) {
  let container: HTMLDivElement | undefined;
  const fragment = createMemo(() => render(props.text));
  // The sanitized nodes go in as they are: no second trip through an HTML parser.
  createEffect(fragment, (nodes) => container?.replaceChildren(nodes));
  return <div class="md" ref={(el) => (container = el)} />;
}
