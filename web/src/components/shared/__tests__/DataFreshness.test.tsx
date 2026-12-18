// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { DataFreshness } from "../DataFreshness";

describe("DataFreshness", () => {
  it("returns null when dataUpdatedAt is undefined", () => {
    const { container } = render(<DataFreshness dataUpdatedAt={undefined} />);
    expect(container.firstChild).toBeNull();
  });

  it('shows "just now" when elapsed < 5s', () => {
    render(<DataFreshness dataUpdatedAt={Date.now()} />);
    expect(screen.getByText("just now")).toBeTruthy();
  });

  it('shows seconds ago when elapsed between 5s and 60s', () => {
    render(<DataFreshness dataUpdatedAt={Date.now() - 15_000} />);
    expect(screen.getByText("15s ago")).toBeTruthy();
  });

  it('shows minutes ago when elapsed between 60s and 3600s', () => {
    render(<DataFreshness dataUpdatedAt={Date.now() - 120_000} />);
    expect(screen.getByText("2m ago")).toBeTruthy();
  });

  it('shows hours ago when elapsed > 3600s', () => {
    render(<DataFreshness dataUpdatedAt={Date.now() - 7_200_000} />);
    expect(screen.getByText("2h ago")).toBeTruthy();
  });

  it("uses success color when fresh (<30s)", () => {
    const { container } = render(<DataFreshness dataUpdatedAt={Date.now()} />);
    expect(container.querySelector(".text-status-success")).toBeTruthy();
  });

  it("uses warning color when stale (>120s)", () => {
    const { container } = render(<DataFreshness dataUpdatedAt={Date.now() - 150_000} />);
    expect(container.querySelector(".text-status-warning")).toBeTruthy();
  });

  it("uses error color when critical (>300s)", () => {
    const { container } = render(<DataFreshness dataUpdatedAt={Date.now() - 400_000} />);
    expect(container.querySelector(".text-status-error")).toBeTruthy();
  });

  it("uses default color when between 30s and 120s", () => {
    const { container } = render(<DataFreshness dataUpdatedAt={Date.now() - 60_000} />);
    expect(container.querySelector(".text-content-tertiary")).toBeTruthy();
  });

  it("has appropriate aria-label", () => {
    render(<DataFreshness dataUpdatedAt={Date.now()} />);
    expect(screen.getByLabelText(/data updated/i)).toBeTruthy();
  });

  it("applies className", () => {
    const { container } = render(<DataFreshness dataUpdatedAt={Date.now()} className="ml-2" />);
    expect(container.querySelector(".ml-2")).toBeTruthy();
  });
});
