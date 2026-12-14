import createDOMPurify from "dompurify";
import { marked } from "marked";

import { stripTitle } from "./noteMockHelpers";

const sanitizer = createDOMPurify(window);

marked.use({
  gfm: true,
});

export interface RenderOptions {
  /** Open every link except a fragment-only one (#section), and every form, in a new tab, with rel="noopener noreferrer". */
  linksInNewTab?: boolean;
}

/** Render Markdown as-is (no title stripping), sanitized with DOMPurify. */
export function renderMarkdown(
  markdown: string,
  options: RenderOptions = {},
): string {
  const raw = markdown.trim();
  if (!raw) return "";

  const parsed = marked.parse(raw, { async: false }) as string;
  const withDiagrams = parsed.replace(
    /<pre><code class="language-mermaid">([\s\S]*?)<\/code><\/pre>/g,
    '<div class="mermaid">$1</div>',
  );

  const clean = sanitizer.sanitize(withDiagrams, {
    ADD_TAGS: ["input"],
    ADD_ATTR: ["checked", "disabled", "type"],
  });
  return options.linksInNewTab ? withLinksInNewTab(clean) : clean;
}

/**
 * A pass over already-sanitized HTML rather than a DOMPurify hook: hooks on the shared sanitizer would apply to
 * every caller, notes included. It only adds target and rel, so the sanitizer's verdict on each href stands.
 */
function withLinksInNewTab(html: string): string {
  const template = document.createElement("template");
  template.innerHTML = html;
  openLinksInNewTab(template.content);
  return template.innerHTML;
}

/**
 * Give everything under `root` that can take the reader to another page target="_blank" and
 * rel="noopener noreferrer": a link, an image-map area and a form. A fragment-only link (#section) is left
 * alone. A link inside an SVG may carry its address in xlink:href.
 */
export function openLinksInNewTab(root: ParentNode): void {
  for (const element of root.querySelectorAll("a, area, form")) {
    if (element.localName !== "form") {
      const href =
        element.getAttribute("href") ?? element.getAttribute("xlink:href");
      if (href === null || href.startsWith("#")) continue;
    }
    element.setAttribute("target", "_blank");
    element.setAttribute("rel", "noopener noreferrer");
  }
}

/** Notes: the leading H1 is the title, shown separately, so drop it. */
export function renderMarkdownBody(
  markdown: string,
  options: RenderOptions = {},
): string {
  return renderMarkdown(stripTitle(markdown), options);
}
