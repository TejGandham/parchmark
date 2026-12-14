import { onBeforeUnmount, onMounted, watch, type Ref } from "vue";

import { openLinksInNewTab } from "./markdownRender";
import { loadMermaid } from "./mermaidLoader";
import { mermaidConfig } from "./mermaidTheme";

const LOAD_FAILED =
  "The diagram renderer did not load. Reload the page to try again.";

/**
 * A diagram wider than its box shrinks to fit, down to this share of its
 * natural size. Past that its labels are too small to read, so the box
 * scrolls sideways.
 */
const SMALLEST_SCALE = 0.6;

/** A diagram in the fallback font is better than no diagram while a font host does not answer. */
const FONT_WAIT_MS = 3000;

/**
 * Mermaid sizes each box to its label, so the label's font has to be there
 * before it measures.
 */
function fontsReady(): Promise<unknown> {
  if (!document.fonts) return Promise.resolve();
  return Promise.race([
    document.fonts.ready,
    new Promise((resolve) => setTimeout(resolve, FONT_WAIT_MS)),
  ]);
}

/** Mermaid writes this id into the SVG, so it is unique across the page. */
let diagramCount = 0;

/** Replace a block's content with its source and one line that says why it was not drawn. */
function showFailure(block: HTMLElement, source: string, reason: string): void {
  const code = document.createElement("pre");
  code.className = "mermaid-source";
  code.textContent = source;
  const note = document.createElement("p");
  note.className = "mermaid-error";
  note.textContent = reason;
  block.replaceChildren(code, note);
  block.dataset.diagram = "failed";
}

/**
 * Replace a block's content with Mermaid's SVG. The SVG is finished in a
 * template first, so a link is never on the page without its new-tab attributes.
 */
function showDrawing(
  block: HTMLElement,
  svg: string,
  linksInNewTab: boolean,
): void {
  const template = document.createElement("template");
  template.innerHTML = svg;
  if (linksInNewTab) openLinksInNewTab(template.content);
  const drawing = template.content.querySelector("svg")!;
  // Mermaid gives the SVG width="100%" and its natural width as max-width.
  const naturalWidth = parseFloat(drawing.style.maxWidth);
  if (naturalWidth > 0) {
    drawing.style.minWidth = `${Math.round(naturalWidth * SMALLEST_SCALE)}px`;
  }
  block.replaceChildren(template.content);
  block.dataset.diagram = "drawn";
}

/** The width a drawing has inside a block. */
function innerWidth(block: HTMLElement): number {
  const probe = document.createElement("div");
  block.append(probe);
  const width = probe.clientWidth;
  probe.remove();
  return width;
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n", 1)[0];
}

/**
 * Draws every `.mermaid` block inside `root` as an SVG, again whenever `html`,
 * `linksInNewTab` or the app theme changes. Mermaid is loaded only when a
 * block exists.
 *
 * A block that cannot be drawn keeps its source, with the reason under it.
 * A diagram can still hold a link or a form at Mermaid's strict security
 * level, so `linksInNewTab` applies to them as it does to the Markdown's own.
 */
export function useMermaidDiagrams(
  root: Readonly<Ref<HTMLElement | null>>,
  html: Readonly<Ref<string>>,
  linksInNewTab: () => boolean,
): void {
  /**
   * The SVG replaces a block's source text, and v-html writes that text
   * again only when the Markdown changes, so a later draw reads it from here.
   */
  const sources = new WeakMap<HTMLElement, string>();
  /** Each draw outdates the one before it; an outdated draw writes nothing. */
  let latestDraw = 0;

  async function draw(): Promise<void> {
    const current = ++latestDraw;
    const blocks = Array.from(
      root.value!.querySelectorAll<HTMLElement>(".mermaid"),
    );
    if (blocks.length === 0) return;
    for (const block of blocks) {
      if (!sources.has(block)) sources.set(block, block.textContent!.trim());
    }

    let mermaid;
    try {
      await fontsReady();
      mermaid = await loadMermaid();
      if (current !== latestDraw) return;
      mermaid.initialize(mermaidConfig(innerWidth(blocks[0])));
    } catch {
      if (current !== latestDraw) return;
      for (const block of blocks) {
        showFailure(block, sources.get(block)!, LOAD_FAILED);
      }
      return;
    }

    for (const block of blocks) {
      const source = sources.get(block)!;
      try {
        const id = `pm-diagram-${++diagramCount}`;
        const { svg } = await mermaid.render(id, source);
        if (current !== latestDraw) return;
        showDrawing(block, svg, linksInNewTab());
      } catch (error) {
        if (current !== latestDraw) return;
        showFailure(block, source, firstLine(error));
      }
    }
  }

  const themeObserver = new MutationObserver(() => void draw());

  onMounted(() => {
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    void draw();
  });

  watch([html, linksInNewTab], () => void draw(), { flush: "post" });

  onBeforeUnmount(() => {
    themeObserver.disconnect();
    latestDraw += 1;
  });
}
