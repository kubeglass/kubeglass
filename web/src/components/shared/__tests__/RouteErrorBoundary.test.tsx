// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

function Broken(): never {
  throw new Error("boom");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("RouteErrorBoundary", () => {
  it("links to the dashboard under the app's base, as the demo's /demo/", async () => {
    vi.stubEnv("BASE_URL", "/demo/");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { RouteErrorBoundary } = await import("../ErrorBoundary");
    render(
      <MemoryRouter>
        <RouteErrorBoundary><Broken /></RouteErrorBoundary>
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "Go to dashboard" })).toHaveAttribute("href", "/demo/");
  });

  it("links to the dashboard under the server's base path", async () => {
    document.head.insertAdjacentHTML("beforeend", '<meta name="kubeglass-base-path" content="/kubeglass">');
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { RouteErrorBoundary } = await import("../ErrorBoundary");
    render(
      <MemoryRouter>
        <RouteErrorBoundary><Broken /></RouteErrorBoundary>
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "Go to dashboard" })).toHaveAttribute("href", "/kubeglass/");
    document.head.querySelector('meta[name="kubeglass-base-path"]')?.remove();
  });
});
