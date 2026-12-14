import { describe, expect, it, vi } from "vitest";

import { loadMermaid } from "../mermaidLoader";

vi.mock("mermaid", () => ({
  default: { initialize: vi.fn(), render: vi.fn() },
}));

describe("loadMermaid", () => {
  it("resolves to Mermaid's default export", async () => {
    const module = await import("mermaid");

    await expect(loadMermaid()).resolves.toBe(module.default);
  });
});
