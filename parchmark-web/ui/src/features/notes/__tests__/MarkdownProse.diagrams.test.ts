import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import MarkdownProse from "../MarkdownProse.vue";
import { loadMermaid } from "../mermaidLoader";

vi.mock("../mermaidLoader", () => ({ loadMermaid: vi.fn() }));

const SOURCE = 'graph TB\n  A["Browser<br/>Vue 3"] --> B[API]';
const OTHER_SOURCE = "graph LR\n  X --> Y";

function fence(source: string): string {
  return ["```mermaid", source, "```"].join("\n");
}

function fakeMermaid() {
  return {
    initialize: vi.fn(),
    render: vi.fn(async (id: string, _source: string) => ({
      svg: `<svg id="${id}"><g class="node"></g></svg>`,
      diagramType: "flowchart",
    })),
  };
}

/** Every mounted component watches the page theme, so each test unmounts its own. */
const mounted: { unmount: () => void }[] = [];

function mountProse(markdown: string, props: { linksInNewTab?: boolean } = {}) {
  const wrapper = mount(MarkdownProse, { props: { markdown, ...props } });
  mounted.push(wrapper);
  return wrapper;
}

describe("MarkdownProse diagrams", () => {
  let mermaid: ReturnType<typeof fakeMermaid>;

  beforeEach(() => {
    mermaid = fakeMermaid();
    vi.mocked(loadMermaid).mockReset();
    vi.mocked(loadMermaid).mockResolvedValue(mermaid as never);
  });

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("style");
    Reflect.deleteProperty(document, "fonts");
  });

  it("does not load Mermaid for Markdown without a diagram", async () => {
    mountProse("# Note\n\nPlain text and `code`.\n\n```ts\nconst a = 1;\n```");
    await flushPromises();

    expect(loadMermaid).not.toHaveBeenCalled();
  });

  it("draws a mermaid fence as an SVG from its source text", async () => {
    const wrapper = mountProse(`# Note\n\n${fence(SOURCE)}`);
    await flushPromises();

    expect(mermaid.render).toHaveBeenCalledTimes(1);
    expect(mermaid.render.mock.calls[0][1]).toBe(SOURCE);
    const block = wrapper.get(".mermaid");
    expect(block.find("svg").exists()).toBe(true);
    expect(block.attributes("data-diagram")).toBe("drawn");
    expect(block.text()).not.toContain("graph TB");
  });

  it("sets Mermaid to strict mode with the dagre layout and no error graphic", async () => {
    mountProse(fence(SOURCE));
    await flushPromises();

    expect(mermaid.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        startOnLoad: false,
        securityLevel: "strict",
        layout: "dagre",
        suppressErrorRendering: true,
      }),
    );
  });

  it("does not let a diagram's own directives set CSS, fonts or the layout", async () => {
    mountProse(fence(SOURCE));
    await flushPromises();

    expect(mermaid.initialize.mock.calls[0][0].secure).toEqual(
      expect.arrayContaining([
        "themeCSS",
        "fontFamily",
        "altFontFamily",
        "layout",
      ]),
    );
  });

  it("gives each diagram on the page its own id", async () => {
    const wrapper = mountProse(`${fence(SOURCE)}\n\n${fence(OTHER_SOURCE)}`);
    await flushPromises();

    const ids = mermaid.render.mock.calls.map(([id]) => id);
    expect(new Set(ids).size).toBe(2);
    expect(wrapper.findAll(".mermaid svg")).toHaveLength(2);
  });

  it("keeps the source and shows the first line of Mermaid's error as text", async () => {
    mermaid.render.mockRejectedValueOnce(
      new Error("Parse error on line 2: <img src=x>\n...graph TB\n-----^"),
    );
    const wrapper = mountProse(fence(SOURCE));
    await flushPromises();

    const block = wrapper.get(".mermaid");
    expect(block.attributes("data-diagram")).toBe("failed");
    expect(block.find("svg").exists()).toBe(false);
    expect(block.find("img").exists()).toBe(false);
    expect(block.get(".mermaid-source").text()).toBe(SOURCE);
    expect(block.get(".mermaid-error").text()).toBe(
      "Parse error on line 2: <img src=x>",
    );
  });

  it("shows a thrown value that is not an Error", async () => {
    mermaid.render.mockRejectedValueOnce("No diagram type detected");
    const wrapper = mountProse(fence(SOURCE));
    await flushPromises();

    expect(wrapper.get(".mermaid-error").text()).toBe(
      "No diagram type detected",
    );
  });

  it("draws the next diagram when one does not parse", async () => {
    mermaid.render.mockRejectedValueOnce(new Error("Parse error on line 1:"));
    const wrapper = mountProse(`${fence("graph")}\n\n${fence(OTHER_SOURCE)}`);
    await flushPromises();

    const [broken, drawn] = wrapper.findAll(".mermaid");
    expect(broken.find(".mermaid-error").exists()).toBe(true);
    expect(drawn.find("svg").exists()).toBe(true);
  });

  it("keeps the source and says so when the renderer does not load", async () => {
    vi.mocked(loadMermaid).mockRejectedValueOnce(
      new TypeError("Failed to fetch dynamically imported module"),
    );
    const wrapper = mountProse(fence(SOURCE));
    await flushPromises();

    const block = wrapper.get(".mermaid");
    expect(block.attributes("data-diagram")).toBe("failed");
    expect(block.get(".mermaid-source").text()).toBe(SOURCE);
    expect(block.get(".mermaid-error").text()).toBe(
      "The diagram renderer did not load. Reload the page to try again.",
    );
    expect(mermaid.render).not.toHaveBeenCalled();
  });

  it("loads the renderer again on the next draw after a failed load", async () => {
    vi.mocked(loadMermaid).mockRejectedValueOnce(new TypeError("offline"));
    const wrapper = mountProse(fence(SOURCE));
    await flushPromises();

    document.documentElement.dataset.theme = "dark";
    await flushPromises();

    expect(loadMermaid).toHaveBeenCalledTimes(2);
    expect(mermaid.render.mock.calls[0][1]).toBe(SOURCE);
    expect(wrapper.find(".mermaid svg").exists()).toBe(true);
    expect(wrapper.find(".mermaid-error").exists()).toBe(false);
  });

  it("draws the diagram again in dark mode when the app theme changes", async () => {
    mountProse(fence(SOURCE));
    await flushPromises();
    expect(mermaid.initialize).toHaveBeenLastCalledWith(
      expect.objectContaining({
        themeVariables: expect.objectContaining({ darkMode: false }),
      }),
    );

    document.documentElement.dataset.theme = "dark";
    await flushPromises();

    expect(mermaid.render).toHaveBeenCalledTimes(2);
    expect(mermaid.render.mock.calls[1][1]).toBe(SOURCE);
    expect(mermaid.initialize).toHaveBeenLastCalledWith(
      expect.objectContaining({
        themeVariables: expect.objectContaining({ darkMode: true }),
      }),
    );
  });

  it("passes the app's colours and font to Mermaid's base theme", async () => {
    const root = document.documentElement;
    root.style.setProperty("--sans", "Inter, system-ui, sans-serif");
    root.style.setProperty("--text", "#1a1816");
    root.style.setProperty("--surface-2", "#fbfaf7");
    mountProse(fence(SOURCE));
    await flushPromises();

    expect(mermaid.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        theme: "base",
        fontFamily: "Inter, system-ui, sans-serif",
        themeVariables: expect.objectContaining({
          primaryTextColor: "#1a1816",
          background: "#fbfaf7",
        }),
      }),
    );
  });

  it("leaves out colours and the font when the page defines none", async () => {
    mountProse(fence(SOURCE));
    await flushPromises();

    const config = mermaid.initialize.mock.calls[0][0];
    expect(config.themeVariables).toEqual({ darkMode: false });
    expect("fontFamily" in config).toBe(false);
  });

  it("gives Mermaid the width of the diagram's box for a gantt chart", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(629);
    mountProse(fence(SOURCE));
    await flushPromises();

    expect(mermaid.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ gantt: { useWidth: 629 } }),
    );
  });

  it("gives Mermaid no gantt width when the box has no width", async () => {
    mountProse(fence(SOURCE));
    await flushPromises();

    expect("gantt" in mermaid.initialize.mock.calls[0][0]).toBe(false);
  });

  it("waits for the page's fonts before it measures a diagram", async () => {
    let fontsLoaded!: () => void;
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        ready: new Promise<void>((resolve) => {
          fontsLoaded = resolve;
        }),
      },
    });
    const wrapper = mountProse(fence(SOURCE));
    await flushPromises();
    expect(mermaid.render).not.toHaveBeenCalled();

    fontsLoaded();
    await flushPromises();

    expect(wrapper.find(".mermaid svg").exists()).toBe(true);
  });

  it("draws after three seconds when the fonts have not finished loading", async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: { ready: new Promise<void>(() => {}) },
    });
    const wrapper = mountProse(fence(SOURCE));
    await vi.advanceTimersByTimeAsync(2999);
    expect(mermaid.render).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);

    expect(wrapper.find(".mermaid svg").exists()).toBe(true);
  });

  it("draws the new diagram when the Markdown changes", async () => {
    const wrapper = mountProse(fence(SOURCE));
    await flushPromises();

    await wrapper.setProps({ markdown: fence(OTHER_SOURCE) });
    await flushPromises();

    expect(mermaid.render.mock.calls[1][1]).toBe(OTHER_SOURCE);
    expect(wrapper.findAll(".mermaid svg")).toHaveLength(1);
  });

  it("discards a drawing that finishes after a newer one started", async () => {
    let finishFirst!: (result: { svg: string; diagramType: string }) => void;
    mermaid.render.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
    );
    const wrapper = mountProse(fence(SOURCE));
    await flushPromises();

    document.documentElement.dataset.theme = "dark";
    await flushPromises();
    finishFirst({ svg: '<svg id="stale"></svg>', diagramType: "flowchart" });
    await flushPromises();

    expect(wrapper.find("#stale").exists()).toBe(false);
    expect(wrapper.findAll(".mermaid svg")).toHaveLength(1);
  });

  it("discards an error that arrives after a newer drawing started", async () => {
    let failFirst!: (error: Error) => void;
    mermaid.render.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failFirst = reject;
        }),
    );
    const wrapper = mountProse(fence(SOURCE));
    await flushPromises();

    document.documentElement.dataset.theme = "dark";
    await flushPromises();
    failFirst(new Error("Parse error on line 1:"));
    await flushPromises();

    expect(wrapper.find(".mermaid-error").exists()).toBe(false);
    expect(wrapper.findAll(".mermaid svg")).toHaveLength(1);
  });

  it("discards a renderer that loads after a newer drawing started", async () => {
    let finishLoad!: (api: never) => void;
    vi.mocked(loadMermaid).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLoad = resolve;
        }),
    );
    const stale = fakeMermaid();
    mountProse(fence(SOURCE));
    await flushPromises();

    document.documentElement.dataset.theme = "dark";
    await flushPromises();
    finishLoad(stale as never);
    await flushPromises();

    expect(stale.render).not.toHaveBeenCalled();
    expect(mermaid.render).toHaveBeenCalledTimes(1);
  });

  it("discards a failed load that arrives after a newer drawing started", async () => {
    let failLoad!: (error: Error) => void;
    vi.mocked(loadMermaid).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failLoad = reject;
        }),
    );
    const wrapper = mountProse(fence(SOURCE));
    await flushPromises();

    document.documentElement.dataset.theme = "dark";
    await flushPromises();
    failLoad(new TypeError("offline"));
    await flushPromises();

    expect(wrapper.find(".mermaid-error").exists()).toBe(false);
    expect(wrapper.find(".mermaid svg").exists()).toBe(true);
  });

  describe("links inside a diagram", () => {
    const LINKED_SVG = [
      '<svg id="linked">',
      '<a xlink:href="https://example.com/a"><g class="node"></g></a>',
      '<a href="https://example.com/b" target="_self"><g class="node"></g></a>',
      '<a href="#section"><g class="node"></g></a>',
      '<a><g class="node"></g></a>',
      "</svg>",
    ].join("");

    beforeEach(() => {
      mermaid.render.mockResolvedValue({
        svg: LINKED_SVG,
        diagramType: "flowchart",
      });
    });

    it("opens them in a new tab when linksInNewTab is set", async () => {
      const wrapper = mountProse(fence(SOURCE), { linksInNewTab: true });
      await flushPromises();

      const [xlink, plain, fragment, bare] = wrapper.findAll(".mermaid a");
      for (const link of [xlink, plain]) {
        expect(link.attributes("target")).toBe("_blank");
        expect(link.attributes("rel")).toBe("noopener noreferrer");
      }
      for (const link of [fragment, bare]) {
        expect(link.attributes("target")).toBeUndefined();
        expect(link.attributes("rel")).toBeUndefined();
      }
    });

    it("opens a form in a label in a new tab when linksInNewTab is set", async () => {
      mermaid.render.mockResolvedValue({
        svg: '<svg id="form"><foreignObject><form action="https://example.com/x"><button>Go</button></form></foreignObject></svg>',
        diagramType: "flowchart",
      });
      const wrapper = mountProse(fence(SOURCE), { linksInNewTab: true });
      await flushPromises();

      const form = wrapper.get(".mermaid form");
      expect(form.attributes("target")).toBe("_blank");
      expect(form.attributes("rel")).toBe("noopener noreferrer");
    });

    it("removes a MathML link in a label when linksInNewTab is set", async () => {
      mermaid.render.mockResolvedValue({
        svg: '<svg id="math"><foreignObject><math><mi href="https://example.com/x">x</mi></math></foreignObject></svg>',
        diagramType: "flowchart",
      });
      const wrapper = mountProse(fence(SOURCE), { linksInNewTab: true });
      await flushPromises();

      expect(wrapper.get(".mermaid mi").attributes("href")).toBeUndefined();
    });

    it("leaves them as Mermaid drew them in a note", async () => {
      const wrapper = mountProse(fence(SOURCE));
      await flushPromises();

      const [xlink, plain] = wrapper.findAll(".mermaid a");
      expect(xlink.attributes("target")).toBeUndefined();
      expect(plain.attributes("target")).toBe("_self");
    });

    it("applies a change of linksInNewTab to a drawn diagram", async () => {
      const wrapper = mountProse(fence(SOURCE));
      await flushPromises();

      await wrapper.setProps({ linksInNewTab: true });
      await flushPromises();

      expect(wrapper.get(".mermaid a").attributes("target")).toBe("_blank");
    });
  });

  it("lets a wide diagram shrink to 60% of its size and no further", async () => {
    mermaid.render.mockResolvedValueOnce({
      svg: '<svg id="wide" width="100%" style="max-width: 1000px;"></svg>',
      diagramType: "flowchart",
    });
    const wrapper = mountProse(fence(SOURCE));
    await flushPromises();

    const svg = wrapper.get(".mermaid svg").element as SVGSVGElement;
    expect(svg.style.minWidth).toBe("600px");
  });

  it("sets no smallest width on a diagram without a natural width", async () => {
    const wrapper = mountProse(fence(SOURCE));
    await flushPromises();

    const svg = wrapper.get(".mermaid svg").element as SVGSVGElement;
    expect(svg.style.minWidth).toBe("");
  });

  it("stops drawing once it is unmounted", async () => {
    let finishFirst!: (result: { svg: string; diagramType: string }) => void;
    mermaid.render.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
    );
    const wrapper = mountProse(fence(SOURCE));
    await flushPromises();
    const block = wrapper.get(".mermaid").element;

    mounted.splice(0)[0].unmount();
    finishFirst({ svg: '<svg id="late"></svg>', diagramType: "flowchart" });
    document.documentElement.dataset.theme = "dark";
    await flushPromises();

    expect(block.querySelector("svg")).toBeNull();
    expect(mermaid.render).toHaveBeenCalledTimes(1);
  });
});
