import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import { MoreIcon, PaperclipIcon, PlusIcon, SearchIcon } from ".";

describe("design-system icons", () => {
  it("renders decorative SVGs by default", () => {
    const wrapper = mount(PlusIcon);

    expect(wrapper.get("svg").attributes("aria-hidden")).toBe("true");
    expect(wrapper.get("path").attributes("d")).toBe("M12 5v14M5 12h14");
  });

  it("renders accessible titles when provided", () => {
    const wrapper = mount(SearchIcon, {
      props: { title: "Search notes" },
    });

    expect(wrapper.get("svg").attributes("role")).toBe("img");
    expect(wrapper.get("title").text()).toBe("Search notes");
  });

  it("supports filled icon geometry", () => {
    const wrapper = mount(MoreIcon);

    expect(wrapper.findAll("circle")).toHaveLength(3);
    expect(wrapper.get("svg").attributes("fill")).toBe("currentColor");
  });

  it("renders the paperclip as a decorative stroke icon", () => {
    const wrapper = mount(PaperclipIcon);

    expect(wrapper.get("svg").attributes("aria-hidden")).toBe("true");
    expect(wrapper.get("svg").attributes("stroke")).toBe("currentColor");
    expect(wrapper.get("path").attributes("d")).toMatch(/^m21.4 11.1/);
  });
});
