// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { lazy, Suspense } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useGlobalKeyboard } from "@/hooks/ui/useGlobalKeyboard";
import { useAppStore } from "@/stores/appStore";

import { paletteHandoff, PaletteLoading } from "../PaletteLoading";

/** The palette's code, which arrives when a test lets it. */
function gatedPalette() {
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => { release = resolve; });
  const Palette = lazy(async () => {
    await arrived;
    // What the palette starts from (CommandPalette's useState initializers read the same).
    return { default: () => <input aria-label="The palette" defaultValue={paletteHandoff.get()?.text} /> };
  });
  return { Palette, release };
}

describe("PaletteLoading", () => {
  const pickerOpened = vi.fn();
  beforeEach(() => {
    useAppStore.getState().setCommandPaletteOpen(false);
    paletteHandoff.set(null);
    renderHook(() => useGlobalKeyboard());
    window.addEventListener("kubeglass:open-namespace-picker", pickerOpened);
  });
  afterEach(() => {
    window.removeEventListener("kubeglass:open-namespace-picker", pickerOpened);
    pickerOpened.mockClear();
    useAppStore.getState().setCommandPaletteOpen(false);
  });

  it("takes the keys typed right after the first ⌘K while the palette's code loads, and hands them to the palette", async () => {
    const user = userEvent.setup();
    const { Palette, release } = gatedPalette();
    render(<Suspense fallback={<PaletteLoading />}><Palette /></Suspense>);
    // The page's shortcuts would take these: n opens the namespace picker.
    await user.keyboard("{Control>}k{/Control}nodes");

    const box = screen.getByRole("textbox", { name: "Command palette" });
    expect(box).toHaveFocus();
    expect(box).toHaveValue("nodes");
    // Handed over as each key comes, which the palette reads again as it takes over.
    expect(paletteHandoff.get()?.text).toBe("nodes");
    expect(pickerOpened).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Command palette" })).toHaveAttribute("data-holds-no-change");

    await act(async () => { release(); });
    expect(await screen.findByRole("textbox", { name: "The palette" })).toHaveValue("nodes");
  });

  it("starts from what the palette was opened with", async () => {
    const user = userEvent.setup();
    const { Palette } = gatedPalette();
    render(<Suspense fallback={<PaletteLoading />}><Palette /></Suspense>);
    await user.keyboard(":po");
    expect(screen.getByRole("textbox", { name: "Command palette" })).toHaveValue(":po");
    expect(paletteHandoff.get()?.text).toBe(":po");
  });

  // "poに" became "poにに": the composition was handed over as typed, and its commit added it again.
  it("hands over the text before a composition under way, and all of it once committed", async () => {
    const user = userEvent.setup();
    const { Palette } = gatedPalette();
    render(<Suspense fallback={<PaletteLoading />}><Palette /></Suspense>);
    await user.keyboard("{Control>}k{/Control}po");
    const box = screen.getByRole("textbox", { name: "Command palette" });
    fireEvent.compositionStart(box);
    fireEvent.change(box, { target: { value: "poに" } });
    expect(paletteHandoff.get()?.text).toBe("po");
    fireEvent.compositionEnd(box);
    fireEvent.change(box, { target: { value: "poに" } });
    expect(paletteHandoff.get()?.text).toBe("poに");
  });

  it("closes on Esc, gives the focus back to what had it, and hands nothing over", async () => {
    const user = userEvent.setup();
    const { Palette } = gatedPalette();
    render(<><button type="button">Search</button><Suspense fallback={<PaletteLoading />}><Palette /></Suspense></>);
    const opener = screen.getByRole("button", { name: "Search" });
    opener.focus();
    await user.keyboard("{Control>}k{/Control}web");
    expect(paletteHandoff.get()?.text).toBe("web");
    expect(paletteHandoff.get()?.opener === opener).toBe(true);

    await user.keyboard("{Escape}");
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
    expect(paletteHandoff.get()).toBeNull();

    // Opened again, it starts empty.
    await user.keyboard("{Control>}k{/Control}");
    expect(screen.getByRole("textbox", { name: "Command palette" })).toHaveValue("");
  });
});
