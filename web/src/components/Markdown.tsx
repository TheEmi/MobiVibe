import { createMemo } from "solid-js";
import { marked } from "marked";
import DOMPurify from "dompurify";

// Agent output is untrusted: sanitize, and open links outside the app.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

export function Markdown(props: { text: string }) {
  const html = createMemo(() => DOMPurify.sanitize(marked.parse(props.text, { async: false, gfm: true })));
  return <div class="md" innerHTML={html()} />;
}
