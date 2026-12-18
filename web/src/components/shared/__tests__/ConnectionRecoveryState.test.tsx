// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { FlaskConical, Plug } from "lucide-react";
import { describe, expect, it, vi } from "vitest";

import { ConnectionRecoveryState } from "../ConnectionRecoveryState";

describe("ConnectionRecoveryState", () => {
  it("renders consistent recovery guidance and actions", () => {
    const onExplore = vi.fn();
    const onConnect = vi.fn();

    render(
      <ConnectionRecoveryState
        description="The backend server or Kubernetes cluster is unreachable."
        detail="This page will load automatically once connected."
        primaryAction={{
          label: "Explore with sample data",
          onClick: onExplore,
          icon: FlaskConical,
          hint: "Try every page with sample data",
        }}
        secondaryAction={{
          label: "Open connection setup",
          onClick: onConnect,
          icon: Plug,
        }}
      />,
    );

    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByText(/waiting for connection/i)).toBeTruthy();
    expect(screen.getByText(/retrying/i)).toBeTruthy();
    expect(screen.getByText(/try every page with sample data/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /explore with sample data/i }));
    fireEvent.click(screen.getByRole("button", { name: /open connection setup/i }));

    expect(onExplore).toHaveBeenCalledTimes(1);
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it("supports the overlay presentation variant", () => {
    const { container } = render(
      <ConnectionRecoveryState
        variant="overlay"
        description="The backend server or Kubernetes cluster is unreachable."
      />,
    );

    expect(container.firstChild).toHaveClass("absolute", "inset-0");
  });
});