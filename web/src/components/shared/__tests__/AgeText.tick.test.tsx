// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgeText, ageTick } from "../AgeText";

describe("AgeText", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-04T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("advances on its own, without its parent re-rendering", () => {
    render(<AgeText date="2026-10-04T11:59:30Z" />);
    expect(screen.getByText("30s")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(100_000); });
    expect(screen.getByText("2m10s")).toBeInTheDocument();
  });

  it("ticks every second while it shows seconds", () => {
    render(<AgeText date="2026-10-04T11:57:02Z" />);
    expect(screen.getByText("2m58s")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText("2m59s")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText("3m")).toBeInTheDocument();
  });

  it("goes back to the slow clock once it shows only minutes", () => {
    const now = Date.parse("2026-10-04T12:00:00Z");
    expect(ageTick("2026-10-04T11:55:00Z", now)).toBe(1000);
    // A date after a stale clock's now is young too.
    expect(ageTick("2026-10-04T12:00:10Z", now)).toBe(1000);
    expect(ageTick("2026-10-04T11:49:00Z", now)).toBe(15_000);
  });
});
