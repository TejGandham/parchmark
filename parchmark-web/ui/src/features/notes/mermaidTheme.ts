import type { MermaidConfig } from "mermaid";

/** Mermaid theme variable to the design token that supplies its colour. */
const THEME_TOKENS: Readonly<Record<string, string>> = {
  background: "--surface-2",
  primaryColor: "--p50",
  primaryTextColor: "--text",
  primaryBorderColor: "--p300",
  secondaryColor: "--n100",
  tertiaryColor: "--surface",
  lineColor: "--text-2",
  textColor: "--text",
  titleColor: "--text",
  clusterBkg: "--surface",
  clusterBorder: "--line-2",
  edgeLabelBackground: "--surface-2",
  noteBkgColor: "--n100",
  noteBorderColor: "--n300",
  noteTextColor: "--text",
  // Mermaid derives pie slices from the three colours above, which are too close to tell apart.
  pie1: "--p100",
  pie2: "--n300",
  pie3: "--p300",
  pie4: "--n200",
  pie5: "--p200",
  pie6: "--n400",
  pie7: "--p50",
  pie8: "--n100",
};

/**
 * Mermaid's settings for this page, read when a diagram is drawn.
 *
 * At `strict`, Mermaid sanitizes HTML in labels (scripts and event handlers
 * are removed), ignores `click … call` and removes `javascript:` addresses,
 * so diagram text gets no more trust than the Markdown around it. It still
 * draws links, a flowchart's `click … href` for one. `secure` names the
 * settings a diagram's own directives may not change; Mermaid adds these to
 * its own list, which holds `securityLevel`. `dagre` keeps the ELK layout
 * chunk, by far the largest one, out of the page, and `layout` is in `secure`
 * so that no diagram fetches it.
 * The colours and the font are the current theme's design tokens, as literal
 * values: Mermaid computes its other colours from them and cannot read a CSS
 * variable.
 *
 * A gantt chart is drawn to a width given up front, `diagramWidth`. Without
 * it Mermaid uses the page width, and the chart then shrinks to fit its box.
 */
export function mermaidConfig(diagramWidth: number): MermaidConfig {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const token = (name: string) => style.getPropertyValue(name).trim();

  const themeVariables: Record<string, string | boolean> = {
    darkMode: root.dataset.theme === "dark",
  };
  for (const [variable, name] of Object.entries(THEME_TOKENS)) {
    const value = token(name);
    if (value) themeVariables[variable] = value;
  }
  const fontFamily = token("--sans");

  return {
    startOnLoad: false,
    securityLevel: "strict",
    secure: ["themeCSS", "fontFamily", "altFontFamily", "layout"],
    layout: "dagre",
    suppressErrorRendering: true,
    theme: "base",
    themeVariables,
    ...(fontFamily ? { fontFamily } : {}),
    ...(diagramWidth > 0
      ? { gantt: { useWidth: Math.floor(diagramWidth) } }
      : {}),
  };
}
