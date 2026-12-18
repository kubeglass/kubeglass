// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const permissionState = {
  loading: false,
  allowed: true,
  tooltip: "Permission denied: Delete",
};

vi.mock("@/hooks/security/usePermissions", () => ({
  usePermissions: () => ({
    can: () => permissionState.allowed,
    canAll: () => permissionState.allowed,
    canAny: () => permissionState.allowed,
    tooltip: () => permissionState.tooltip,
    result: () => undefined,
    loading: permissionState.loading,
    error: false,
    results: new Map(),
  }),
}));

vi.mock("@/components/ui", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { PermissionGate } from "../PermissionGate";

describe("PermissionGate", () => {
  beforeEach(() => {
    permissionState.loading = false;
    permissionState.allowed = true;
    permissionState.tooltip = "Permission denied: Delete";
  });

  it("does not throw when a loading permission gate becomes hidden", () => {
    permissionState.loading = true;
    permissionState.allowed = false;

    const { rerender, container } = render(
      <PermissionGate action="pod:delete" fallback="hide">
        <button type="button">Delete pod</button>
      </PermissionGate>,
    );

    expect(screen.getByRole("button", { name: /delete pod/i })).toBeInTheDocument();

    permissionState.loading = false;

    expect(() => {
      rerender(
        <PermissionGate action="pod:delete" fallback="hide">
          <button type="button">Delete pod</button>
        </PermissionGate>,
      );
    }).not.toThrow();

    expect(container).toBeEmptyDOMElement();
  });

  it("does not throw when a denied permission gate becomes allowed", () => {
    permissionState.allowed = false;

    const { rerender } = render(
      <PermissionGate action="pod:delete">
        <button type="button">Delete pod</button>
      </PermissionGate>,
    );

    expect(screen.getByText(/delete pod/i).closest("button")).toHaveAttribute("aria-disabled", "true");

    permissionState.allowed = true;

    expect(() => {
      rerender(
        <PermissionGate action="pod:delete">
          <button type="button">Delete pod</button>
        </PermissionGate>,
      );
    }).not.toThrow();

    expect(screen.getByText(/delete pod/i).closest("button")).not.toHaveAttribute("aria-disabled");
  });
});
