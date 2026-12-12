import { describe, expect, it } from "vitest";

import indexHtml from "../index.html?raw";

describe("index.html", () => {
  it("asks Dark Reader to leave the page alone, because the app ships its own dark theme", () => {
    const page = new DOMParser().parseFromString(indexHtml, "text/html");

    // Dark Reader only honours the lock as a child of <head>.
    expect(
      page.head.querySelector(':scope > meta[name="darkreader-lock"]'),
    ).not.toBeNull();
  });
});
