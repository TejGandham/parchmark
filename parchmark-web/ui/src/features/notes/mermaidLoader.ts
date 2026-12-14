import type { Mermaid } from "mermaid";

/** Mermaid sits in its own chunk, fetched the first time a page shows a diagram. */
export function loadMermaid(): Promise<Mermaid> {
  return import("mermaid").then((module) => module.default);
}
