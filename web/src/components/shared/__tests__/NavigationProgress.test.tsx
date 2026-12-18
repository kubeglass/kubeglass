// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, render, screen } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NavigationProgress } from "../NavigationProgress";
import { markRouteCommitted, resetShellNavigationProgressState } from "../shellNavigationProgressState";

const locationState = {
  pathname: "/",
  search: "",
  hash: "",
  state: null,
  key: "root",
};
const locationListeners = new Set<() => void>();
let locationSnapshot = { ...locationState };

let activeFetches = 0;

function setTestLocation(next: Partial<typeof locationState>) {
  Object.assign(locationState, next);
  locationSnapshot = { ...locationState };
  locationListeners.forEach((listener) => listener());
}

vi.mock("react-router", () => ({
  useLocation: () => {
    return useSyncExternalStore(
      (listener) => {
        locationListeners.add(listener);
        return () => locationListeners.delete(listener);
      },
      () => locationSnapshot,
      () => locationSnapshot,
    );
  },
}));

vi.mock("@tanstack/react-query", () => ({
  useIsFetching: () => activeFetches,
}));

describe("NavigationProgress", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: false,
        media: "(prefers-reduced-motion: reduce)",
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: vi.fn(() => null),
    });
    activeFetches = 0;
    locationState.pathname = "/";
    locationState.search = "";
    locationState.key = "root";
    locationListeners.clear();
    locationSnapshot = { ...locationState };
    resetShellNavigationProgressState();
    markRouteCommitted("/");
  });

  afterEach(() => {
    if (vi.isFakeTimers()) {
      act(() => {
        vi.runOnlyPendingTimers();
      });
    }
    vi.useRealTimers();
  });

  it("does not render on initial load", () => {
    const { container } = render(<NavigationProgress />);
    expect(container.firstChild).toBeNull();
  });

  it("shows progress for route transitions that remain pending", async () => {
    render(<NavigationProgress />);

    act(() => {
      setTestLocation({ pathname: "/timeline", key: "timeline" });
    });

    act(() => {
      vi.advanceTimersByTime(95);
    });

    expect(screen.getByRole("progressbar")).toBeTruthy();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe("Opening page");

    act(() => {
      markRouteCommitted("/timeline");
    });
    act(() => {
      vi.advanceTimersByTime(220);
    });

    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("does not flash for instant route transitions", () => {
    render(<NavigationProgress />);

    act(() => {
      setTestLocation({ pathname: "/monitoring", key: "monitoring" });
    });
    act(() => {
      markRouteCommitted("/monitoring");
    });

    act(() => {
      vi.advanceTimersByTime(95);
    });

    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("exposes accessible progress semantics while visible", () => {
    render(<NavigationProgress />);

    activeFetches = 1;
    act(() => {
      setTestLocation({ pathname: "/inventory", key: "inventory" });
    });

    act(() => {
      vi.advanceTimersByTime(95);
    });

    const progressbar = screen.getByRole("progressbar");
    expect(progressbar.getAttribute("aria-label")).toBe("Page loading");
    expect(progressbar.getAttribute("aria-valuemin")).toBe("0");
    expect(progressbar.getAttribute("aria-valuemax")).toBe("100");
    expect(progressbar.getAttribute("aria-valuetext")).toBe("Opening page");
  });

  it("uses reduced-motion friendly transitions when requested", () => {
    // Without the deprecated addListener and removeListener, which it doesn't use.
    vi.mocked(window.matchMedia).mockImplementation(() => ({
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as MediaQueryList);

    render(<NavigationProgress />);

    act(() => {
      setTestLocation({ pathname: "/settings", key: "settings" });
    });

    act(() => {
      vi.advanceTimersByTime(95);
    });

    const bar = screen.getByRole("progressbar").firstElementChild as HTMLDivElement;
    expect(bar.style.transition).toContain("transform 120ms linear");
  });
});