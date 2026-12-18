// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { SearchInput } from "@/components/ui/SearchInput";

describe("SearchInput", () => {
  it("renders a search input", () => {
    render(<SearchInput value="" onChange={() => {}} />);
    expect(screen.getByRole("searchbox")).toBeTruthy();
  });

  it("renders with placeholder", () => {
    render(<SearchInput value="" onChange={() => {}} placeholder="Filter pods…" />);
    expect(screen.getByPlaceholderText("Filter pods…")).toBeTruthy();
  });

  it("uses default placeholder when none provided", () => {
    render(<SearchInput value="" onChange={() => {}} />);
    expect(screen.getByPlaceholderText("Search…")).toBeTruthy();
  });

  it("displays the current value", () => {
    render(<SearchInput value="nginx" onChange={() => {}} />);
    expect(screen.getByRole("searchbox")).toHaveValue("nginx");
  });

  it("calls onChange on input", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<SearchInput value="" onChange={onChange} />);
    await user.type(screen.getByRole("searchbox"), "pod");
    expect(onChange).toHaveBeenCalledWith("p");
    expect(onChange).toHaveBeenCalledWith("po");
    expect(onChange).toHaveBeenCalledWith("pod");
  });

  it("shows clear button when value is present", () => {
    render(<SearchInput value="test" onChange={() => {}} />);
    expect(screen.getByLabelText("Clear search")).toBeTruthy();
  });

  // WCAG 2.2 2.5.8: a target of at least 24 by 24 px. The button has no
  // background, so a larger box doesn't change how it looks; the icon stays
  // where it was, 18 px from the right edge.
  it("gives the clear button a 24 px target, with its icon where it was", () => {
    render(<SearchInput value="test" onChange={() => {}} />);
    const clear = screen.getByLabelText("Clear search");
    expect(clear).toHaveClass("size-6", "right-1.5");
    expect(clear).not.toHaveClass("w-5", "h-5");
    expect(clear.querySelector("svg")).toHaveClass("w-3.5", "h-3.5");
  });

  it("hides clear button when value is empty", () => {
    render(<SearchInput value="" onChange={() => {}} />);
    expect(screen.queryByLabelText("Clear search")).toBeNull();
  });

  it("clears value on clear button click", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<SearchInput value="test" onChange={onChange} />);
    await user.click(screen.getByLabelText("Clear search"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("debounces onChange when debounce > 0", () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    render(<SearchInput value="" onChange={onChange} debounce={300} />);
    const input = screen.getByRole("searchbox");

    fireEvent.change(input, { target: { value: "abc" } });

    // Not called yet - still debouncing
    expect(onChange).not.toHaveBeenCalled();

    // Advance past debounce window
    vi.advanceTimersByTime(350);
    expect(onChange).toHaveBeenCalledWith("abc");
    vi.useRealTimers();
  });

  it("merges wrapperClassName on outer div", () => {
    const { container } = render(
      <SearchInput value="" onChange={() => {}} wrapperClassName="w-64" />,
    );
    expect(container.firstElementChild!.className).toContain("w-64");
  });

  it("merges className on the input element", () => {
    render(<SearchInput value="" onChange={() => {}} className="text-lg" />);
    expect(screen.getByRole("searchbox").className).toContain("text-lg");
  });

  it("shows a spinner when pending", () => {
    const { container } = render(
      <SearchInput value="pods" onChange={() => {}} isPending aria-label="Filter resources" />,
    );
    expect(container.querySelector(".animate-spin")).not.toBeNull();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(
      <SearchInput value="nginx" onChange={() => {}} aria-label="Filter resources" />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
