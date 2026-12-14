import createDOMPurify from "dompurify";
import { marked } from "marked";

import { stripTitle } from "./noteMockHelpers";

const sanitizer = createDOMPurify(window);

marked.use({
  gfm: true,
});

export interface RenderOptions {
  /** Open every link except a fragment-only one (#section), and every form, in a new tab, with rel="noopener noreferrer". A MathML link is removed. */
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

const MATHML = "http://www.w3.org/1998/Math/MathML";

/**
 * Keep everything under `root` from taking the reader's own tab to another page. A link, an image-map area
 * and a form get target="_blank" and rel="noopener noreferrer"; a fragment-only link (#section) is left
 * alone. A link inside an SVG may carry its address in xlink:href. A MathML element can carry a link too
 * (Firefox follows it) and cannot take a target, so it loses the link.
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
  for (const element of root.querySelectorAll("math, math *")) {
    if (element.namespaceURI !== MATHML) continue;
    element.removeAttribute("href");
    element.removeAttribute("xlink:href");
  }
}

/** Notes: the leading H1 is the title, shown separately, so drop it. */
export function renderMarkdownBody(
  markdown: string,
  options: RenderOptions = {},
): string {
  return renderMarkdown(stripTitle(markdown), options);
}
