// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * On the Timeline hub the digits switch its tabs, as on every hub: with
 * favorite namespaces, 2 picked the second favorite and stayed on the
 * Timeline, while without them it opened the Audit log, so the one key did
 * two things depending on what the user couldn't see.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

vi.mock("@/hooks/ui/useNavContext", () => ({ useNavContext: () => ({}) }));
vi.mock("@/hooks/kube-query/resource-hooks", async (orig) => ({ ...(await orig<object>()), usePods: () => ({ data: undefined }), useNamespaces: () => ({ data: undefined }) }));
vi.mock("@/hooks/observability/useChanges", async (orig) => ({
  ...(await orig<object>()),
  useChanges: () => ({ data: { changes: [], total: 0, since: "" }, isLoading: false, error: null, refetch: () => {} }),
}));
vi.mock("@/hooks/observability/useTimeline", () => ({
  useTimeline: () => ({ data: { entries: [], total: 0, window: { start: "", end: "" }, changesSince: "" }, isLoading: false, error: null, refetch: () => {} }),
}));

import { HubPage } from "@/components/shared/HubPage";
import { useGlobalKeyboard } from "@/hooks/ui/useGlobalKeyboard";

import TimelinePage from "../observe/TimelinePage";

function Keys() {
  useGlobalKeyboard();
  return null;
}
function Address() {
  return <output data-testid="address">{useLocation().search}</output>;
}

describe("the Timeline hub's digits", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "dev", currentNamespace: "payments", pinnedNamespaces: ["shop", "kube-system"], recentNamespaces: {} });
  });

  it("switch its tabs, whatever the favorite namespaces", () => {
    render(
      <MemoryRouter initialEntries={["/timeline"]}>
        <HubPage hubId="timeline" panels={{ timeline: TimelinePage, audit: () => <p>audit panel</p> }} />
        <Keys />
        <Address />
      </MemoryRouter>,
    );
    fireEvent.keyDown(document.body, { key: "2" });
    expect(screen.getByTestId("address")).toHaveTextContent("tab=audit");
    expect(useAppStore.getState().currentNamespace).toBe("payments");
    fireEvent.keyDown(document.body, { key: "1" });
    expect(screen.getByTestId("address")).not.toHaveTextContent("tab=audit");
    expect(useAppStore.getState().currentNamespace).toBe("payments");
  });
});
