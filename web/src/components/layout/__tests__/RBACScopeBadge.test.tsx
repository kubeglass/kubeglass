// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const profileState = {
  scope: "minimal",
  loading: false,
};

const appState = {
  impersonation: null as { user: string; groups: string[] } | null,
  demoActive: false,
};

vi.mock("@/contexts/CapabilityProfileContext", () => ({
  useProfile: () => ({
    scope: profileState.scope,
    loading: profileState.loading,
  }),
}));

vi.mock("@/stores/appStore", () => ({
  useAppStore: (selector: (state: typeof appState) => unknown) => selector(appState),
}));

import { RBACScopeBadge } from "../RBACScopeBadge";

describe("RBACScopeBadge", () => {
  beforeEach(() => {
    profileState.scope = "minimal";
    profileState.loading = false;
    appState.impersonation = null;
    appState.demoActive = false;
  });

  it("does not throw when loading resolves to impersonation", () => {
    profileState.loading = true;

    const { rerender, container } = render(<RBACScopeBadge key="loading" />);

    expect(container).toBeEmptyDOMElement();

    profileState.loading = false;
    appState.impersonation = { user: "alice", groups: ["devs"] };

    expect(() => {
      rerender(<RBACScopeBadge key="impersonating" />);
    }).not.toThrow();

    expect(screen.getByLabelText(/viewing the cluster as another user/i)).toBeInTheDocument();
  });

  it("does not throw when impersonation is cleared and the badge hides", () => {
    appState.impersonation = { user: "alice", groups: ["devs"] };

    const { rerender, container } = render(<RBACScopeBadge key="impersonating" />);

    expect(screen.getByLabelText(/viewing the cluster as another user/i)).toBeInTheDocument();

    appState.impersonation = null;

    expect(() => {
      rerender(<RBACScopeBadge key="hidden" />);
    }).not.toThrow();

    expect(container).toBeEmptyDOMElement();
  });

  it("shows demo access when demo mode is active", () => {
    appState.demoActive = true;

    render(<RBACScopeBadge />);

    expect(screen.getByLabelText(/demo mode/i)).toBeInTheDocument();
  });
});