// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listeners = new Set<() => void>();

const healthStore = {
  snapshot: {
    data: { healthy: true } as { healthy: boolean; reason?: string; statusCode?: number; why?: { reason: string; program?: string } },
    isFetching: false,
  },
};

const invalidateQueries = vi.fn();
const demoState = { enabled: false };

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries }),
}));

const answeredState = { answered: false };

vi.mock("@/hooks/cluster/useHealthCheck", async () => {
  const React = await import("react");
  const useSnapshot = () => React.useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => healthStore.snapshot,
    () => healthStore.snapshot,
  );

  return {
    // As reachOf, for a server that answered before.
    useServerReach: () => {
      const { data, isFetching } = useSnapshot();
      const reach = data.healthy ? "ok" : data.reason === "cluster" ? "cluster" : "lost";
      return { reach, health: data, retry: () => {}, retrying: isFetching };
    },
    useClusterAnswered: () => answeredState.answered,
    // As in useHealthCheck: Settings and Clusters › Add cluster show even without a connection.
    pageHandlesConnection: (pathname: string, search: string) =>
      pathname === "/settings" || (pathname === "/clusters" && new URLSearchParams(search).get("tab") === "add"),
  };
});

vi.mock("@/lib/api", () => ({
  addActAsParams: (p: URLSearchParams) => p,
  isDemoMode: () => demoState.enabled,
}));

vi.mock("@/components/ui", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>{children}</button>
  ),
}));

import { useAppStore } from "@/stores/appStore";

import { ConnectionBanner } from "../ConnectionBanner";

const renderAt = (path: string) => render(<MemoryRouter initialEntries={[path]}><ConnectionBanner /></MemoryRouter>);
const update = (data: typeof healthStore.snapshot.data) => {
  healthStore.snapshot = { data, isFetching: false };
  act(() => {
    listeners.forEach((listener) => listener());
  });
};

describe("ConnectionBanner", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listeners.clear();
    healthStore.snapshot = { data: { healthy: true }, isFetching: false };
    demoState.enabled = false;
    answeredState.answered = false;
    invalidateQueries.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("on a page that handles the connection itself (Settings, Add cluster)", () => {
    it("says why when the backend goes from healthy to unreachable", () => {
      const { container } = renderAt("/settings");
      expect(container).toBeEmptyDOMElement();

      expect(() => update({ healthy: false, reason: "network" })).not.toThrow();
      expect(screen.getByText(/lost the connection to KubeGlass/i)).toBeInTheDocument();
    });

    it("shows recovery after reconnection and then hides again", () => {
      const { container } = renderAt("/clusters?tab=add");

      update({ healthy: false, reason: "cluster", statusCode: 502 });
      expect(screen.getByText(/can't reach/i)).toBeInTheDocument();

      expect(() => update({ healthy: true })).not.toThrow();
      expect(screen.getByText(/connection restored/i)).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(container).toBeEmptyDOMElement();
    });

    it("checks the server again when retry is pressed", () => {
      healthStore.snapshot = { data: { healthy: false, reason: "timeout" }, isFetching: false };
      renderAt("/settings");

      fireEvent.click(screen.getByRole("button", { name: /check the server again/i }));
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["healthz"] });
    });
  });

  describe("on any other page", () => {
    // A page that has nothing yet is covered by what replaces it (App's
    // DisconnectedOverlay): "Connecting…", the unreachable cluster's screen,
    // or the lost connection. A banner above it would say it twice.
    it("shows nothing while a cluster that never answered doesn't", () => {
      const { container } = renderAt("/resources/pods");
      update({ healthy: false, reason: "cluster", statusCode: 502 });
      expect(container).toBeEmptyDOMElement();
      update({ healthy: false, reason: "network" });
      expect(container).toBeEmptyDOMElement();
    });

    // "disconnected 1s ago" to "5s ago" was a status that changed every second of an outage.
    it("keeps the seconds since the connection went out of what a screen reader hears", () => {
      answeredState.answered = true;
      renderAt("/resources/pods");
      update({ healthy: false, reason: "network" });
      act(() => { vi.advanceTimersByTime(3000); });
      const status = screen.getByRole("status");
      expect(status).toHaveTextContent(/disconnected 3s ago/i);
      const copy = status.cloneNode(true) as Element;
      copy.querySelectorAll("[aria-hidden=true]").forEach((n) => n.remove());
      expect(copy.textContent).not.toMatch(/\ds ago/);
    });

    // A cluster that answered keeps its page: the banner says the data may be old.
    it("keeps the page and says so when a cluster that answered stops", () => {
      answeredState.answered = true;
      renderAt("/resources/pods");
      update({ healthy: false, reason: "cluster", statusCode: 502 });
      expect(screen.getByRole("status")).toHaveTextContent(/can't reach/i);
      expect(screen.getByRole("status")).toHaveTextContent(/may be out of date/i);
      update({ healthy: false, reason: "network" });
      expect(screen.getByRole("status")).toHaveTextContent(/lost the connection to KubeGlass/i);
    });

    // It said "Can't reach" for each, a slow cluster in red, while the status chip said why.
    it("says why the cluster can't be used, a slow one in amber", () => {
      answeredState.answered = true;
      useAppStore.setState({ currentContext: "prod" });
      renderAt("/resources/pods");
      update({ healthy: false, reason: "cluster", why: { reason: "slow" } });
      expect(screen.getByRole("status")).toHaveTextContent("prod is slow to answer");
      expect(screen.getByRole("status").className).toMatch(/status-warning/);
      update({ healthy: false, reason: "cluster", why: { reason: "pluginMissing", program: "aws" } });
      expect(screen.getByRole("status")).toHaveTextContent("Can't use prod: Plugin not installed");
      expect(screen.getByRole("status").className).toMatch(/status-error/);
    });

    it("still says the connection is back when it returns", () => {
      const { container } = renderAt("/");
      update({ healthy: false, reason: "network" });
      update({ healthy: true });
      expect(screen.getByText(/connection restored/i)).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(container).toBeEmptyDOMElement();
    });
  });

  it("shows nothing in demo mode", () => {
    demoState.enabled = true;
    healthStore.snapshot = { data: { healthy: false, reason: "network" }, isFetching: false };
    const { container } = renderAt("/settings");
    expect(container).toBeEmptyDOMElement();
  });
});
