// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useFittingPlaceholder } from "@/hooks/ui/useFittingPlaceholder";

function Box({ candidates }: { candidates: string[] }) {
  const ref = useRef<HTMLInputElement>(null);
  return <input ref={ref} aria-label="box" placeholder={useFittingPlaceholder(ref, candidates)} />;
}

/** Lays the box out `width` px wide, its text 7 px a character. */
function layOut(width: number) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ font: "", measureText: (s: string) => ({ width: s.length * 7 }) } as unknown as CanvasRenderingContext2D);
}

const LONG = "Filter: name, app=web, !exclude, /regex/";

describe("useFittingPlaceholder", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps the long placeholder where it fits", () => {
    layOut(400);
    render(<Box candidates={[LONG, "Filter…"]} />);
    expect(screen.getByRole("textbox")).toHaveAttribute("placeholder", LONG);
  });

  it("gives way to the short one in a narrow box", () => {
    layOut(200);
    render(<Box candidates={[LONG, "Filter…"]} />);
    expect(screen.getByRole("textbox")).toHaveAttribute("placeholder", "Filter…");
  });

  it("takes the last when none fits, and the first before the box is laid out", () => {
    layOut(20);
    const { unmount } = render(<Box candidates={[LONG, "Filter…"]} />);
    expect(screen.getByRole("textbox")).toHaveAttribute("placeholder", "Filter…");
    unmount();
    layOut(0);
    render(<Box candidates={[LONG, "Filter…"]} />);
    expect(screen.getByRole("textbox")).toHaveAttribute("placeholder", LONG);
  });
});
