import DOMPurify from "dompurify";
import { describe, expect, it } from "vitest";

import { renderMarkdown, renderMarkdownBody } from "../markdownRender";

describe("renderMarkdownBody", () => {
  it("strips the first H1 title and preserves markdown structure", () => {
    const html = renderMarkdownBody(`# Morning Pages

## What it's for

> The page asks for nothing back.

- Don't stop moving the pen`);

    expect(html).not.toContain("<h1");
    expect(html).not.toContain("Morning Pages");
    expect(html).toContain("<h2>What it's for</h2>");
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<li>Don't stop moving the pen</li>");
  });

  it("renders GFM tables and task-list checkboxes", () => {
    const html = renderMarkdownBody(`# Reading list

| Title | Author | Why |
| --- | --- | --- |
| The Craftsman | Sennett | Making as thinking |

- [x] Write up the rollout plan
- [ ] Review Sam's PR`);

    expect(html).toContain("<table>");
    expect(html).toContain("<th>Title</th>");
    expect(html).toContain("<th>Author</th>");
    expect(html).toContain("<th>Why</th>");
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("checked");
    expect(html).toContain("disabled");
  });

  it("sanitizes scripts and event handler attributes", () => {
    const html = renderMarkdownBody(`# Unsafe

<script>alert("bad")</script>
<img src="x" onerror="alert('bad')" />
<a href="javascript:alert('bad')">bad link</a>`);

    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
    expect(html).toContain("<img");
    expect(html).toContain(">bad link</a>");
  });
});

describe("renderMarkdown links", () => {
  const LINKS = `[Example link](https://example.com/page)

[Jump](#section)

<a href="javascript:alert('bad')">bad link</a>`;

  function anchors(html: string): HTMLAnchorElement[] {
    const template = document.createElement("template");
    template.innerHTML = html;
    return [...template.content.querySelectorAll("a")];
  }

  it("opens a link to another page in a new tab when linksInNewTab is set", () => {
    const [external] = anchors(renderMarkdown(LINKS, { linksInNewTab: true }));

    expect(external.getAttribute("href")).toBe("https://example.com/page");
    expect(external.getAttribute("target")).toBe("_blank");
    expect(external.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("leaves a fragment-only link alone", () => {
    const [, fragment] = anchors(
      renderMarkdown(LINKS, { linksInNewTab: true }),
    );

    expect(fragment.getAttribute("href")).toBe("#section");
    expect(fragment.hasAttribute("target")).toBe(false);
    expect(fragment.hasAttribute("rel")).toBe(false);
  });

  it("still strips a javascript: href when linksInNewTab is set", () => {
    const html = renderMarkdown(LINKS, { linksInNewTab: true });

    expect(html).not.toContain("javascript:");
    expect(html).toContain(">bad link</a>");
  });

  it("leaves note links unchanged", () => {
    const links = [
      ...anchors(renderMarkdown(LINKS)),
      ...anchors(renderMarkdownBody(`# Title\n\n${LINKS}`)),
    ];

    expect(links).toHaveLength(6);
    for (const link of links) {
      expect(link.hasAttribute("target")).toBe(false);
      expect(link.hasAttribute("rel")).toBe(false);
    }
  });

  const FORM =
    '<form action="https://example.com/search"><button>Go</button></form>';
  const AREA =
    '<img src="map.png" usemap="#m" alt=""><map name="m"><area shape="rect" coords="0,0,9,9" href="https://example.com/area"></map>';

  function first(html: string, selector: string): Element {
    const template = document.createElement("template");
    template.innerHTML = html;
    return template.content.querySelector(selector)!;
  }

  it.each([
    ["a form", FORM, "form"],
    ["an image-map area", AREA, "area"],
  ])(
    "opens %s in a new tab when linksInNewTab is set",
    (_name, html, selector) => {
      const element = first(
        renderMarkdown(html, { linksInNewTab: true }),
        selector,
      );

      expect(element.getAttribute("target")).toBe("_blank");
      expect(element.getAttribute("rel")).toBe("noopener noreferrer");
    },
  );

  // Firefox follows a link on a MathML element, and that element cannot take a target.
  const MATH =
    '<math href="https://example.com/root"><mrow xlink:href="https://example.com/row"><mi href="https://example.com/mi">x</mi><mtext><a href="https://example.com/inner">in</a></mtext></mrow></math>';

  it("removes the link from a MathML element when linksInNewTab is set", () => {
    const html = renderMarkdown(MATH, { linksInNewTab: true });

    for (const selector of ["math", "mrow", "mi"]) {
      const element = first(html, selector);
      expect(element.hasAttribute("href")).toBe(false);
      expect(element.hasAttribute("xlink:href")).toBe(false);
    }
    const inner = first(html, "a");
    expect(inner.getAttribute("href")).toBe("https://example.com/inner");
    expect(inner.getAttribute("target")).toBe("_blank");
  });

  it("leaves a MathML link unchanged in a note", () => {
    expect(first(renderMarkdown(MATH), "mi").getAttribute("href")).toBe(
      "https://example.com/mi",
    );
  });

  it("leaves a form and an image-map area unchanged in a note", () => {
    expect(first(renderMarkdown(FORM), "form").hasAttribute("target")).toBe(
      false,
    );
    expect(first(renderMarkdown(AREA), "area").hasAttribute("target")).toBe(
      false,
    );
  });

  // Mermaid puts hooks of its own on that instance the first time it draws a diagram.
  it("is not changed by a hook on the default DOMPurify instance", () => {
    DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "A") node.setAttribute("target", "_top");
    });
    try {
      const [link] = anchors(renderMarkdown("[page](https://example.com/)"));

      expect(link.hasAttribute("target")).toBe(false);
    } finally {
      DOMPurify.removeAllHooks();
    }
  });
});
