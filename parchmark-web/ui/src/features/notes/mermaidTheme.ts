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
};

/**
 * Mermaid's settings for this page, read when a diagram is drawn.
 *
 * `strict` makes Mermaid escape HTML in labels and ignore click actions, so
 * diagram text gets no more trust than the Markdown around it. `dagre` keeps
 * the ELK layout chunk, the largest one, out of the page. The colours and the
 * font are the current theme's design tokens, as literal values: Mermaid
 * computes its other colours from them and cannot read a CSS variable.
 */
export function mermaidConfig(): MermaidConfig {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const token = (name: string) => style.getPropertyValue(name).trim();

  const themeVariables: Record<string, string> = {};
  for (const [variable, name] of Object.entries(THEME_TOKENS)) {
    const value = token(name);
    if (value) themeVariables[variable] = value;
  }
  const fontFamily = token("--sans");

  return {
    startOnLoad: false,
    securityLevel: "strict",
    layout: "dagre",
    suppressErrorRendering: true,
    theme: "base",
    darkMode: root.dataset.theme === "dark",
    themeVariables,
    ...(fontFamily ? { fontFamily } : {}),
  };
}
