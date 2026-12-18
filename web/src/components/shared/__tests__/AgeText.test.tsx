// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AgeText, getAgeColorClass } from "../AgeText";

describe("getAgeColorClass", () => {
  it("returns accent for resources < 5 minutes old", () => {
    const now = new Date();
    const twoMinAgo = new Date(now.getTime() - 2 * 60 * 1000);
    expect(getAgeColorClass(twoMinAgo)).toBe("text-accent");
  });

  it("returns content for resources < 1 hour old", () => {
    const now = new Date();
    const thirtyMinAgo = new Date(now.getTime() - 30 * 60 * 1000);
    expect(getAgeColorClass(thirtyMinAgo)).toBe("text-content");
  });

  it("returns content-secondary for resources < 1 day old", () => {
    const now = new Date();
    const sixHoursAgo = new Date(now.getTime() - 6 * 3600 * 1000);
    expect(getAgeColorClass(sixHoursAgo)).toBe("text-content-secondary");
  });

  it("returns content-tertiary for resources >= 1 day old", () => {
    const now = new Date();
    const twoDaysAgo = new Date(now.getTime() - 2 * 86400 * 1000);
    expect(getAgeColorClass(twoDaysAgo)).toBe("text-content-tertiary");
  });

  it("returns content-tertiary for invalid dates", () => {
    expect(getAgeColorClass("not-a-date")).toBe("text-content-tertiary");
  });

  it("accepts ISO string dates", () => {
    const now = new Date();
    const recentISO = new Date(now.getTime() - 60 * 1000).toISOString();
    expect(getAgeColorClass(recentISO)).toBe("text-accent");
  });
});

describe("AgeText", () => {
  it("renders formatted age text", () => {
    const now = new Date();
    const fiveMinAgo = new Date(now.getTime() - 5 * 60 * 1000);
    render(<AgeText date={fiveMinAgo} />);
    expect(screen.getByText(/5m/)).toBeInTheDocument();
  });

  it("applies accent color for very new resources", () => {
    vi.useFakeTimers();
    const now = new Date("2026-03-11T12:00:00Z");
    vi.setSystemTime(now);

    const oneMinAgo = new Date(now.getTime() - 60 * 1000);
    const { container } = render(<AgeText date={oneMinAgo} />);
    const span = container.querySelector("span");
    expect(span?.className).toContain("text-accent");

    vi.useRealTimers();
  });

  it("applies tertiary color for old resources", () => {
    vi.useFakeTimers();
    const now = new Date("2026-03-11T12:00:00Z");
    vi.setSystemTime(now);

    const threeDaysAgo = new Date(now.getTime() - 3 * 86400 * 1000);
    const { container } = render(<AgeText date={threeDaysAgo} />);
    const span = container.querySelector("span");
    expect(span?.className).toContain("text-content-tertiary");

    vi.useRealTimers();
  });

  it("includes title attribute with ISO date", () => {
    const date = "2026-03-10T10:00:00Z";
    const { container } = render(<AgeText date={date} />);
    const span = container.querySelector("span");
    expect(span?.getAttribute("title")).toBe(date);
  });

  it("accepts custom className", () => {
    const { container } = render(<AgeText date={new Date()} className="font-mono" />);
    const span = container.querySelector("span");
    expect(span?.className).toContain("font-mono");
  });
});
