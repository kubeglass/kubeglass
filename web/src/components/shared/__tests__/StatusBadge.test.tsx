// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tests for StatusBadge component - status-based color branches.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as Record<string, unknown>),
    cn: (...args: unknown[]) =>
      args.flat().filter((a) => typeof a === "string").join(" "),
  };
});

import { StatusBadge } from "../StatusBadge";

describe("StatusBadge", () => {
  it("renders the status text", () => {
    render(<StatusBadge status="Running" />);
    expect(screen.getByText("Running")).toBeInTheDocument();
  });

  it("says a Kubernetes state as kubectl prints it", () => {
    render(<StatusBadge status="NotReady" />);
    expect(screen.getByText("NotReady")).toBeInTheDocument();
  });

  it("applies success dot color for Running status", () => {
    const { container } = render(<StatusBadge status="Running" />);
    const dot = container.querySelector(".w-1\\.5");
    expect(dot?.className).toContain("bg-status-success");
  });

  it("applies the progress dot color for Pending status", () => {
    const { container } = render(<StatusBadge status="Pending" />);
    const dot = container.querySelector(".w-1\\.5");
    expect(dot?.className).toContain("bg-status-info");
    expect(dot?.className).not.toContain("animate-pulse");
  });

  it("draws healthy statuses as plain text, problems as a tinted chip", () => {
    render(<><StatusBadge status="Running" /><StatusBadge status="CrashLoopBackOff" /></>);
    expect(screen.getByText("Running").className).not.toContain("bg-status");
    expect(screen.getByText("CrashLoopBackOff").className).toContain("bg-status-error-muted");
  });

  it("applies error dot color for Failed status", () => {
    const { container } = render(<StatusBadge status="Failed" />);
    const dot = container.querySelector(".w-1\\.5");
    expect(dot?.className).toContain("bg-status-error");
  });

  it("applies tertiary dot color for unknown statuses", () => {
    const { container } = render(<StatusBadge status="Succeeded" />);
    const dot = container.querySelector(".w-1\\.5");
    expect(dot?.className).toContain("bg-content-tertiary");
  });

  it("renders inline-flex span wrapper", () => {
    render(<StatusBadge status="Active" />);
    const badge = screen.getByText("Active").closest("span");
    expect(badge?.className).toContain("inline-flex");
  });
});
