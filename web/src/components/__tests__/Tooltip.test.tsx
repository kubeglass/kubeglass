// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { Tooltip } from "@/components/ui/Tooltip";

describe("Tooltip", () => {
  it("renders children", () => {
    render(<Tooltip content="Help text"><button>Hover me</button></Tooltip>);
    expect(screen.getByRole("button", { name: "Hover me" })).toBeTruthy();
  });

  it("renders tooltip content in the DOM", () => {
    render(<Tooltip content="Help text"><span>Trigger</span></Tooltip>);
    expect(screen.getByRole("tooltip", { hidden: true })).toBeTruthy();
    expect(screen.getByText("Help text")).toBeTruthy();
  });

  it("keeps the trigger but shows nothing while disabled", () => {
    const { rerender } = render(<Tooltip content="Cut words" disabled><button>Cut words</button></Tooltip>);
    const button = screen.getByRole("button");
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    expect(button).not.toHaveAttribute("aria-describedby");
    rerender(<Tooltip content="Cut words"><button>Cut words</button></Tooltip>);
    // The same element, so it keeps its focus.
    expect(screen.getByRole("button")).toBe(button);
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent("Cut words");
  });

  it("leaves the trigger undescribed when the bubble only repeats its name", () => {
    render(<Tooltip content="Restarts" describes={false}><button>Restarts</button></Tooltip>);
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent("Restarts");
    expect(screen.getByRole("button")).not.toHaveAttribute("aria-describedby");
  });

  it("renders nothing extra when content is empty", () => {
    render(<Tooltip content=""><span>No tip</span></Tooltip>);
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
  });

  it("renders nothing extra when content is null", () => {
    render(<Tooltip content={null}><span>No tip</span></Tooltip>);
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
  });

  it("applies top placement by default", () => {
    render(<Tooltip content="Top tip"><span>Trigger</span></Tooltip>);
    const tooltip = screen.getByRole("tooltip", { hidden: true });
    expect(tooltip).toHaveAttribute("data-side", "top");
    expect(tooltip.className).toContain("pb-1.5");
  });

  it("applies bottom placement", () => {
    render(<Tooltip content="Bottom tip" placement="bottom"><span>Trigger</span></Tooltip>);
    const tooltip = screen.getByRole("tooltip", { hidden: true });
    expect(tooltip).toHaveAttribute("data-side", "bottom");
    expect(tooltip.className).toContain("pt-1.5");
  });

  it("applies left placement", () => {
    render(<Tooltip content="Left tip" placement="left"><span>Trigger</span></Tooltip>);
    const tooltip = screen.getByRole("tooltip", { hidden: true });
    expect(tooltip).toHaveAttribute("data-side", "left");
    expect(tooltip.className).toContain("pr-1.5");
  });

  it("applies right placement", () => {
    render(<Tooltip content="Right tip" placement="right"><span>Trigger</span></Tooltip>);
    const tooltip = screen.getByRole("tooltip", { hidden: true });
    expect(tooltip).toHaveAttribute("data-side", "right");
    expect(tooltip.className).toContain("pl-1.5");
  });

  it("applies maxWidth style", () => {
    render(<Tooltip content="Wide tip" maxWidth={500}><span>Trigger</span></Tooltip>);
    const tooltip = screen.getByRole("tooltip", { hidden: true });
    expect(tooltip.style.maxWidth).toBe("500px");
  });

  it("applies mono font class when mono=true", () => {
    render(<Tooltip content="code" mono><span>Trigger</span></Tooltip>);
    const inner = screen.getByText("code");
    expect(inner.className).toContain("font-mono");
  });

  it("describes the trigger itself, so it is read when the trigger has focus", () => {
    render(<Tooltip content="Description"><button>Trigger</button></Tooltip>);
    expect(screen.getByRole("button")).toHaveAccessibleDescription("Description");
  });

  it("keeps the bubble out of lists that may only hold their items", async () => {
    const { container } = render(
      <div role="tablist" aria-label="Kinds">
        <Tooltip content="All pods"><button role="tab" aria-selected="true">Pods</button></Tooltip>
      </div>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("merges custom className on wrapper", () => {
    render(<Tooltip content="Tip" className="my-class"><span>Trigger</span></Tooltip>);
    const wrapper = screen.getByText("Trigger").parentElement!;
    expect(wrapper.className).toContain("my-class");
  });

  it("has no accessibility violations", async () => {
    const { container } = render(
      <Tooltip content="Helpful description">
        <button>Accessible trigger</button>
      </Tooltip>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe("Tooltip opening and closing", () => {
  const bubble = () => screen.getByRole("tooltip", { hidden: true });

  it("opens on keyboard focus, and Escape hides it with the focus left on the trigger", async () => {
    const user = userEvent.setup();
    render(<Tooltip content="Help"><button>Trigger</button></Tooltip>);
    expect(bubble()).toHaveAttribute("data-state", "closed");
    await user.tab();
    expect(screen.getByRole("button")).toHaveFocus();
    expect(bubble()).toHaveAttribute("data-state", "open");
    await user.keyboard("{Escape}");
    expect(bubble()).toHaveAttribute("data-state", "closed");
    expect(screen.getByRole("button")).toHaveFocus();
    // Back on the trigger, it opens again.
    await user.tab({ shift: true });
    await user.tab();
    expect(bubble()).toHaveAttribute("data-state", "open");
  });

  it("stays closed after a tap, though the tapped button keeps the focus", async () => {
    const user = userEvent.setup();
    render(<Tooltip content="Help"><button>Trigger</button></Tooltip>);
    await user.pointer({ keys: "[TouchA]", target: screen.getByRole("button") });
    expect(screen.getByRole("button")).toHaveFocus();
    expect(bubble()).toHaveAttribute("data-state", "closed");
  });

  it("stays open while the mouse is on the trigger or on the bubble, and closes when it leaves both", async () => {
    const user = userEvent.setup();
    render(<><Tooltip content="Help"><button>Trigger</button></Tooltip><p>Elsewhere</p></>);
    await user.hover(screen.getByRole("button"));
    expect(bubble()).toHaveAttribute("data-state", "open");
    await user.hover(screen.getByText("Help"));
    expect(bubble()).toHaveAttribute("data-state", "open");
    await user.hover(screen.getByText("Elsewhere"));
    expect(bubble()).toHaveAttribute("data-state", "closed");
  });

  it("closes when the mouse leaves after a click, though the button keeps the focus", async () => {
    const user = userEvent.setup();
    render(<><Tooltip content="Help"><button>Trigger</button></Tooltip><p>Elsewhere</p></>);
    await user.click(screen.getByRole("button"));
    expect(screen.getByRole("button")).toHaveFocus();
    await user.hover(screen.getByText("Elsewhere"));
    expect(bubble()).toHaveAttribute("data-state", "closed");
  });

  it("hides on Escape while the mouse is over it, until the mouse comes back", async () => {
    const user = userEvent.setup();
    render(<><Tooltip content="Help"><button>Trigger</button></Tooltip><p>Elsewhere</p></>);
    await user.hover(screen.getByRole("button"));
    await user.keyboard("{Escape}");
    expect(bubble()).toHaveAttribute("data-state", "closed");
    await user.hover(screen.getByText("Elsewhere"));
    await user.hover(screen.getByRole("button"));
    expect(bubble()).toHaveAttribute("data-state", "open");
  });

  describe("Escape and the page's own Escape", () => {
    // The page's keys listen on window and skip a key something has handled.
    const pageEscape = vi.fn();
    const onWindowKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) pageEscape(); };
    afterEach(() => window.removeEventListener("keydown", onWindowKey));

    it("from the trigger, Escape is for the tooltip only, and the page stays", async () => {
      window.addEventListener("keydown", onWindowKey);
      const user = userEvent.setup();
      render(<Tooltip content="Help"><button>Trigger</button></Tooltip>);
      await user.tab();
      await user.keyboard("{Escape}");
      expect(bubble()).toHaveAttribute("data-state", "closed");
      expect(pageEscape).not.toHaveBeenCalled();
      // With the tooltip gone, Escape is the page's again.
      await user.keyboard("{Escape}");
      expect(pageEscape).toHaveBeenCalledOnce();
    });

    it("with the focus elsewhere, Escape hides a hovered tooltip and still does what it does there", async () => {
      window.addEventListener("keydown", onWindowKey);
      const user = userEvent.setup();
      render(<><Tooltip content="Help"><button>Trigger</button></Tooltip><input aria-label="Filter" /></>);
      await user.click(screen.getByRole("textbox"));
      await user.hover(screen.getByRole("button"));
      await user.keyboard("{Escape}");
      expect(bubble()).toHaveAttribute("data-state", "closed");
      expect(pageEscape).toHaveBeenCalledOnce();
    });

    it("after a click on the trigger, Escape hides the tooltip and still does what it does there", async () => {
      window.addEventListener("keydown", onWindowKey);
      const user = userEvent.setup();
      render(<Tooltip content="Help"><button>Trigger</button></Tooltip>);
      await user.click(screen.getByRole("button"));
      expect(bubble()).toHaveAttribute("data-state", "open");
      await user.keyboard("{Escape}");
      expect(bubble()).toHaveAttribute("data-state", "closed");
      expect(pageEscape).toHaveBeenCalledOnce();
    });
  });
});

describe("Tooltip opened by a tap (tap)", () => {
  const bubble = () => screen.getByRole("tooltip", { hidden: true });
  const tapOn = (user: ReturnType<typeof userEvent.setup>, target: Element) => user.pointer({ keys: "[TouchA]", target });
  const renderTap = () => render(
    <>
      <Tooltip content="You may not delete pods here" tap><span role="button" tabIndex={0} aria-disabled="true">Delete</span></Tooltip>
      <p>Elsewhere</p>
    </>,
  );

  it("opens on a tap, as a finger has no hover, and a tap elsewhere closes it", async () => {
    const user = userEvent.setup();
    renderTap();
    await tapOn(user, screen.getByRole("button"));
    expect(bubble()).toHaveAttribute("data-state", "open");
    // The finger left the trigger when it lifted; the bubble stays to be read.
    await tapOn(user, screen.getByText("You may not delete pods here"));
    expect(bubble()).toHaveAttribute("data-state", "open");
    await tapOn(user, screen.getByText("Elsewhere"));
    expect(bubble()).toHaveAttribute("data-state", "closed");
  });

  it("closes on another tap on the trigger, or Escape", async () => {
    const user = userEvent.setup();
    renderTap();
    await tapOn(user, screen.getByRole("button"));
    await tapOn(user, screen.getByRole("button"));
    expect(bubble()).toHaveAttribute("data-state", "closed");
    await tapOn(user, screen.getByRole("button"));
    await user.keyboard("{Escape}");
    expect(bubble()).toHaveAttribute("data-state", "closed");
    // And a tap opens it again.
    await tapOn(user, screen.getByRole("button"));
    expect(bubble()).toHaveAttribute("data-state", "open");
  });

  it("leaves a mouse to hovering: a click doesn't keep it open once the mouse leaves", async () => {
    const user = userEvent.setup();
    renderTap();
    await user.click(screen.getByRole("button"));
    expect(bubble()).toHaveAttribute("data-state", "open");
    await user.hover(screen.getByText("Elsewhere"));
    expect(bubble()).toHaveAttribute("data-state", "closed");
  });
});

describe("Tooltip size and place", () => {
  const bubble = () => screen.getByRole("tooltip", { hidden: true });
  afterEach(() => vi.restoreAllMocks());

  /** Lays the page out as a browser would: the trigger at rect, the bubble width by height. */
  function layout(rect: { left: number; top: number }, size = { width: 120, height: 28 }) {
    const box = { ...rect, right: rect.left + 32, bottom: rect.top + 32, width: 32, height: 32, x: rect.left, y: rect.top };
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ ...box, toJSON: () => box });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(size.width);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(size.height);
  }

  it("is as wide as its text on every side, up to its most", () => {
    for (const placement of ["top", "bottom", "bottom-end", "left", "right"] as const) {
      const { unmount } = render(<Tooltip content="Copy name" placement={placement}><button>Trigger</button></Tooltip>);
      expect(bubble().className).toContain("w-max");
      expect(bubble().style.maxWidth).toBe("360px");
      unmount();
    }
  });

  it("opens below a trigger at the top of the window", async () => {
    layout({ left: 400, top: 4 });
    const user = userEvent.setup();
    render(<Tooltip content="Copy name"><button>Trigger</button></Tooltip>);
    await user.hover(screen.getByRole("button"));
    expect(bubble()).toHaveAttribute("data-state", "open");
    expect(bubble()).toHaveAttribute("data-side", "bottom");
    expect(bubble().style.top).toBe("36px");
  });

  it("moves in from the edge of the window it would pass", async () => {
    layout({ left: 2, top: 300 });
    const user = userEvent.setup();
    render(<Tooltip content="Copy name"><button>Trigger</button></Tooltip>);
    await user.tab();
    expect(bubble()).toHaveAttribute("data-side", "top");
    // Centered on the trigger it would start at 18 - 60 = -42; it starts 8 px in,
    // and ends where the trigger starts: 300 - 6 - 28.
    expect(bubble().style.left).toBe("8px");
    expect(bubble().style.top).toBe("266px");
  });

  it("is drawn outside a box that cuts off its overflow, such as a list cell", () => {
    render(<div data-testid="cell" style={{ overflow: "hidden" }}><Tooltip content="Filter by kube-system"><button>kube-system</button></Tooltip></div>);
    expect(screen.getByTestId("cell")).not.toContainElement(bubble());
    expect(bubble().className).toContain("fixed");
  });
});
