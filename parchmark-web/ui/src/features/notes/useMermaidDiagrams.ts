import { onBeforeUnmount, onMounted, watch, type Ref } from "vue";

import { loadMermaid } from "./mermaidLoader";
import { mermaidConfig } from "./mermaidTheme";

const LOAD_FAILED =
  "The diagram renderer did not load. Reload the page to try again.";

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

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n", 1)[0];
}

/**
 * Draws every `.mermaid` block inside `root` as an SVG, again whenever `html`
 * or the app theme changes. Mermaid is loaded only when a block exists.
 *
 * A block that cannot be drawn keeps its source, with the reason under it.
 */
export function useMermaidDiagrams(
  root: Readonly<Ref<HTMLElement | null>>,
  html: Readonly<Ref<string>>,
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
      // Mermaid sizes each box to its label, so the label's font has to be there first.
      await document.fonts?.ready;
      mermaid = await loadMermaid();
      if (current !== latestDraw) return;
      mermaid.initialize(mermaidConfig());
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
        block.innerHTML = svg;
        block.dataset.diagram = "drawn";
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

  watch(html, () => void draw(), { flush: "post" });

  onBeforeUnmount(() => {
    themeObserver.disconnect();
    latestDraw += 1;
  });
}
