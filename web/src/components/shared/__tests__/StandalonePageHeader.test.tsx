// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { StandalonePageHeader } from "../StandalonePageHeader";

beforeEach(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: vi.fn(() => null),
  });
});

describe("StandalonePageHeader", () => {
  it("renders title, subtitle, badge, and actions", () => {
    render(
      <MemoryRouter>
        <StandalonePageHeader
          title="Distributed Tracing"
          subtitle="Investigate request flow across services."
          icon={<span aria-hidden="true">I</span>}
          badge={<span>Healthy</span>}
          actions={<button type="button">Open</button>}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole("heading", { name: "Distributed Tracing" })).toBeInTheDocument();
    expect(screen.getByText("Investigate request flow across services.")).toBeInTheDocument();
    expect(screen.getByText("Healthy")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open" })).toBeInTheDocument();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(
      <MemoryRouter>
        <StandalonePageHeader
          title="Metrics explorer"
          subtitle="Query PromQL and reuse useful results."
          actions={<button type="button">History</button>}
        />
      </MemoryRouter>,
    );

    expect(await axe(container)).toHaveNoViolations();
  });
});