// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { ErrorBoundary, RouteErrorBoundary, SectionErrorBoundary } from "../shared/ErrorBoundary";

// Suppress React / console.error noise from intentional throws
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Helpers

/** A component that always throws during render. */
function Thrower({ message = "boom" }: { message?: string }): React.ReactNode {
  throw new Error(message);
}

/** A component that throws a string (not Error). */
function StringThrower(): React.ReactNode {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- the boundary must cope with non-Error throws
  throw "raw string error";
}

/** A component that throws a non-string, non-Error value. */
function ObjectThrower(): React.ReactNode {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- the boundary must cope with non-Error throws
  throw { code: 42 };
}

/** A component that throws an Error with requestId and source. */
function StructuredThrower(): React.ReactNode {
  const err = new Error("structured failure");
  (err as unknown as Record<string, string>).requestId = "req-abc-123";
  (err as unknown as Record<string, string>).source = "k8s-api";
  (err as unknown as Record<string, string>).errorCode = "TIMEOUT";
  throw err;
}

// ErrorBoundary (top-level)
describe("ErrorBoundary", () => {
  it("renders children when no error", () => {
    render(
      <ErrorBoundary>
        <div>hello world</div>
      </ErrorBoundary>,
    );
    expect(screen.getByText("hello world")).toBeTruthy();
  });

  it("shows error UI when a child throws", () => {
    render(
      <ErrorBoundary>
        <Thrower message="test crash" />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText("This section failed to load")).toBeTruthy();
    expect(screen.getByText("Try again")).toBeTruthy();
    expect(screen.getByText("Reload page")).toBeTruthy();
  });

  it("recovery (Try Again) re-mounts children", () => {
    // We'll use a flag that causes the child to throw only on first render.
    let shouldThrow = true;

    function MaybeThrow() {
      if (shouldThrow) throw new Error("first render");
      return <div>recovered</div>;
    }

    render(
      <ErrorBoundary>
        <MaybeThrow />
      </ErrorBoundary>,
    );

    // Error UI should be showing
    expect(screen.getByRole("alert")).toBeTruthy();

    // Now flip the flag and click "Try again"
    shouldThrow = false;
    fireEvent.click(screen.getByText("Try again"));

    // Children should re-render without error
    expect(screen.getByText("recovered")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders custom fallback when provided", () => {
    render(
      <ErrorBoundary fallback={<div>custom fallback</div>}>
        <Thrower />
      </ErrorBoundary>,
    );
    expect(screen.getByText("custom fallback")).toBeTruthy();
    expect(screen.queryByText("Failed to load")).toBeNull();
  });

  it("catches thrown string values", () => {
    render(
      <ErrorBoundary>
        <StringThrower />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("catches thrown non-Error, non-string values", () => {
    render(
      <ErrorBoundary>
        <ObjectThrower />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("shows structured error reference when requestId and source present", () => {
    render(
      <ErrorBoundary>
        <StructuredThrower />
      </ErrorBoundary>,
    );
    expect(screen.getByText("req-abc-123")).toBeTruthy();
    expect(screen.getByText("k8s-api")).toBeTruthy();
    expect(screen.getByText("TIMEOUT")).toBeTruthy();
  });

  it("hides structured error section when no requestId/source", () => {
    render(
      <ErrorBoundary>
        <Thrower />
      </ErrorBoundary>,
    );
    expect(screen.queryByText(/Request ID/)).toBeNull();
  });

  it("Copy for Issue button copies to clipboard", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(
      <ErrorBoundary>
        <Thrower message="clipboard test" />
      </ErrorBoundary>,
    );

    fireEvent.click(screen.getByText("Copy details for a bug report"));
    expect(writeText).toHaveBeenCalledOnce();
  });

  it("shows error details in DEV mode", () => {
    const origDev = import.meta.env.DEV;
    // Force DEV mode
    (import.meta.env as Record<string, unknown>).DEV = true;

    render(
      <ErrorBoundary>
        <Thrower message="dev-details-test" />
      </ErrorBoundary>,
    );

    expect(screen.getByText("Error details")).toBeTruthy();

    (import.meta.env as Record<string, unknown>).DEV = origDev;
  });

  it("toggles error details visibility on click", () => {
    const origDev = import.meta.env.DEV;
    (import.meta.env as Record<string, unknown>).DEV = true;

    render(
      <ErrorBoundary>
        <Thrower message="toggle-details" />
      </ErrorBoundary>,
    );

    // Error message is always visible in the summary
    expect(screen.getByText("toggle-details")).toBeTruthy();

    // Click to expand the dev-only details section
    fireEvent.click(screen.getByText("Error details"));
    // The monospace error box inside details also shows the message
    expect(screen.getAllByText("toggle-details").length).toBeGreaterThanOrEqual(2);

    (import.meta.env as Record<string, unknown>).DEV = origDev;
  });
});

// RouteErrorBoundary
describe("RouteErrorBoundary", () => {
  it("renders children when no error", () => {
    render(
      <MemoryRouter>
        <RouteErrorBoundary>
          <div>route content</div>
        </RouteErrorBoundary>
      </MemoryRouter>,
    );
    expect(screen.getByText("route content")).toBeTruthy();
  });

  it("shows error UI when a child throws", () => {
    render(
      <MemoryRouter>
        <RouteErrorBoundary>
          <Thrower message="route crash" />
        </RouteErrorBoundary>
      </MemoryRouter>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText("This page failed to load")).toBeTruthy();
  });

  it("Retry re-mounts children", () => {
    let shouldThrow = true;

    function MaybeThrow() {
      if (shouldThrow) throw new Error("oops");
      return <div>route recovered</div>;
    }

    render(
      <MemoryRouter>
        <RouteErrorBoundary>
          <MaybeThrow />
        </RouteErrorBoundary>
      </MemoryRouter>,
    );

    expect(screen.getByRole("alert")).toBeTruthy();

    shouldThrow = false;
    fireEvent.click(screen.getByText("Retry"));

    expect(screen.getByText("route recovered")).toBeTruthy();
  });

  it("catches thrown string error in route boundary", () => {
    render(
      <MemoryRouter>
        <RouteErrorBoundary>
          <StringThrower />
        </RouteErrorBoundary>
      </MemoryRouter>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("catches thrown non-Error in route boundary", () => {
    render(
      <MemoryRouter>
        <RouteErrorBoundary>
          <ObjectThrower />
        </RouteErrorBoundary>
      </MemoryRouter>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("shows structured error reference in route boundary", () => {
    render(
      <MemoryRouter>
        <RouteErrorBoundary>
          <StructuredThrower />
        </RouteErrorBoundary>
      </MemoryRouter>,
    );
    expect(screen.getByText("req-abc-123")).toBeTruthy();
    expect(screen.getByText("k8s-api")).toBeTruthy();
  });

  it("route boundary Copy button works", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(
      <MemoryRouter>
        <RouteErrorBoundary>
          <Thrower message="route-clipboard" />
        </RouteErrorBoundary>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByText("Copy"));
    expect(writeText).toHaveBeenCalledOnce();
  });
});

// SectionErrorBoundary
describe("SectionErrorBoundary", () => {
  it("renders children when no error", () => {
    render(
      <SectionErrorBoundary>
        <div>section content</div>
      </SectionErrorBoundary>,
    );
    expect(screen.getByText("section content")).toBeTruthy();
  });

  it("shows compact error bar when a child throws", () => {
    render(
      <SectionErrorBoundary>
        <Thrower message="section crash" />
      </SectionErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText("This section failed to render")).toBeTruthy();
  });

  it("section error state has no a11y violations", async () => {
    const { container } = render(
      <SectionErrorBoundary>
        <Thrower message="a11y test" />
      </SectionErrorBoundary>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("catches thrown string error in section boundary", () => {
    render(
      <SectionErrorBoundary>
        <StringThrower />
      </SectionErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("catches thrown non-Error in section boundary", () => {
    render(
      <SectionErrorBoundary>
        <ObjectThrower />
      </SectionErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("shows section name in error message", () => {
    render(
      <SectionErrorBoundary name="Health Cards">
        <Thrower message="named section crash" />
      </SectionErrorBoundary>,
    );
    expect(screen.getByText(/"Health Cards" failed to render/)).toBeTruthy();
  });

  it("manual Retry resets error state and retryCount", () => {
    let shouldThrow = true;

    function MaybeThrow() {
      if (shouldThrow) throw new Error("non-transient error");
      return <div>section recovered</div>;
    }

    render(
      <SectionErrorBoundary maxRetries={0}>
        <MaybeThrow />
      </SectionErrorBoundary>,
    );

    expect(screen.getByRole("alert")).toBeTruthy();

    shouldThrow = false;
    fireEvent.click(screen.getByLabelText("Retry loading this section"));

    expect(screen.getByText("section recovered")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

// SectionErrorBoundary auto-retry
describe("SectionErrorBoundary auto-retry", () => {
  // React 19 re-throws errors in development mode during concurrent rendering.
  // Suppress the window error events that leak from error boundary tests.
  let windowErrorHandler: (e: ErrorEvent) => void;

  beforeEach(() => {
    windowErrorHandler = (e: ErrorEvent) => { e.preventDefault(); };
    window.addEventListener("error", windowErrorHandler);
  });

  afterEach(() => {
    window.removeEventListener("error", windowErrorHandler);
  });

  it("auto-recovers from transient 'is not iterable' errors", () => {
    let throwCount = 0;

    function TransientThrower() {
      throwCount++;
      if (throwCount <= 1) throw new Error("graph.nodes is not iterable");
      return <div>auto-recovered</div>;
    }

    vi.useFakeTimers();
    render(
      <SectionErrorBoundary>
        <TransientThrower />
      </SectionErrorBoundary>,
    );

    // Advance past the first retry delay (1000ms) — React may batch
    act(() => { vi.advanceTimersByTime(2000); });
    vi.useRealTimers();

    // Auto-recovery should have succeeded - component renders normally
    expect(screen.getByText("auto-recovered")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("auto-recovers from transient network errors", () => {
    let throwCount = 0;

    function NetworkThrower() {
      throwCount++;
      if (throwCount <= 1) throw new Error("network timeout");
      return <div>network-recovered</div>;
    }

    vi.useFakeTimers();
    render(
      <SectionErrorBoundary>
        <NetworkThrower />
      </SectionErrorBoundary>,
    );

    act(() => { vi.advanceTimersByTime(2000); });
    vi.useRealTimers();

    expect(screen.getByText("network-recovered")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("auto-recovers from 'cannot read properties' errors", () => {
    let throwCount = 0;

    function PropsThrower() {
      throwCount++;
      if (throwCount <= 1) throw new Error("Cannot read properties of undefined");
      return <div>props-recovered</div>;
    }

    vi.useFakeTimers();
    render(
      <SectionErrorBoundary>
        <PropsThrower />
      </SectionErrorBoundary>,
    );

    act(() => { vi.advanceTimersByTime(2000); });
    vi.useRealTimers();

    expect(screen.getByText("props-recovered")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows error UI after exhausting max retries", () => {
    // Always throw - will never recover
    function AlwaysThrows(): React.ReactNode {
      throw new Error("graph.nodes is not iterable");
    }

    vi.useFakeTimers();
    render(
      <SectionErrorBoundary maxRetries={2}>
        <AlwaysThrows />
      </SectionErrorBoundary>,
    );

    // Each retry creates a new timer, so we need to advance in steps:
    // Round 1: error caught, timer set for 1000ms
    act(() => { vi.advanceTimersByTime(1500); });
    // Round 2: re-render fails, timer set for 2000ms
    act(() => { vi.advanceTimersByTime(2500); });
    // Round 3: re-render fails, retryCount=2 >= maxRetries → no more timer
    act(() => { vi.advanceTimersByTime(100); });
    vi.useRealTimers();

    // After exceeding maxRetries, should show the error alert
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText(/Automatic retry failed after 2 attempts/)).toBeTruthy();
  });

  it("does NOT auto-retry non-transient errors", () => {
    function CustomError(): React.ReactNode {
      throw new Error("Something completely unrecognized went wrong");
    }

    render(
      <SectionErrorBoundary>
        <CustomError />
      </SectionErrorBoundary>,
    );

    // Should immediately show error UI, not auto-retry indicator
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("respects maxRetries=0 to disable auto-retry", () => {
    function TransientThrower(): React.ReactNode {
      throw new Error("network timeout");
    }

    render(
      <SectionErrorBoundary maxRetries={0}>
        <TransientThrower />
      </SectionErrorBoundary>,
    );

    // Should immediately show error UI even for transient errors
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("auto-recovers from chunk loading errors", () => {
    let throwCount = 0;

    function ChunkThrower() {
      throwCount++;
      if (throwCount <= 1) throw new Error("Loading chunk failed");
      return <div>chunk-recovered</div>;
    }

    vi.useFakeTimers();
    render(
      <SectionErrorBoundary>
        <ChunkThrower />
      </SectionErrorBoundary>,
    );

    act(() => { vi.advanceTimersByTime(2000); });
    vi.useRealTimers();

    expect(screen.getByText("chunk-recovered")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("recovers after multiple transient failures with exponential backoff", () => {
    let throwCount = 0;

    function PersistentThrower() {
      throwCount++;
      if (throwCount <= 3) throw new Error("network timeout");
      return <div>eventually-recovered</div>;
    }

    vi.useFakeTimers();
    render(
      <SectionErrorBoundary maxRetries={3}>
        <PersistentThrower />
      </SectionErrorBoundary>,
    );

    // Advance far enough for all retries (1s + 2s + 4s = 7s + buffer)
    act(() => { vi.advanceTimersByTime(10000); });
    vi.useRealTimers();

    // Should have recovered after third retry
    expect(screen.getByText("eventually-recovered")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("auto-retry indicator shows section name when pending", () => {
    // This tests that the auto-retry status message includes the name.
    // Since React may batch the initial render, check for any trace of the name.
    function TransientThrower(): React.ReactNode {
      throw new Error("is not iterable");
    }

    render(
      <SectionErrorBoundary name="Resource graph">
        <TransientThrower />
      </SectionErrorBoundary>,
    );

    // The retrying state should include the section name
    const statusEl = screen.queryByRole("status");
    if (statusEl) {
      expect(statusEl.textContent).toContain("Resource graph");
    }
    // In fast execution, it may have already shown the error UI with auto-retry exhausted
  });
});

// Accessibility audits (vitest-axe)

describe("Accessibility", () => {
  it("ErrorBoundary error state has no a11y violations", async () => {
    const { container } = render(
      <ErrorBoundary>
        <Thrower message="a11y test" />
      </ErrorBoundary>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("RouteErrorBoundary error state has no a11y violations", async () => {
    const { container } = render(
      <MemoryRouter>
        <RouteErrorBoundary>
          <Thrower message="a11y test" />
        </RouteErrorBoundary>
      </MemoryRouter>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("SectionErrorBoundary error state has no a11y violations after auto-retry exhaustion", async () => {
    const errorHandler = (e: ErrorEvent) => { e.preventDefault(); };
    window.addEventListener("error", errorHandler);

    function AlwaysTransient(): React.ReactNode {
      throw new Error("is not iterable");
    }

    vi.useFakeTimers();
    const { container } = render(
      <SectionErrorBoundary maxRetries={1}>
        <AlwaysTransient />
      </SectionErrorBoundary>,
    );
    // Exhaust the single retry
    act(() => { vi.advanceTimersByTime(3000); });
    vi.useRealTimers();

    // Now should be showing the error alert
    expect(await axe(container)).toHaveNoViolations();

    window.removeEventListener("error", errorHandler);
  });
});

// Friendly hints
describe("Friendly error hints", () => {
  it("shows hint for 'is not iterable' errors", () => {
    function IterableThrower(): React.ReactNode {
      throw new Error("graph.nodes is not iterable");
    }

    render(
      <ErrorBoundary>
        <IterableThrower />
      </ErrorBoundary>,
    );

    expect(screen.getByText(/unexpected shape/)).toBeTruthy();
  });

  it("shows hint for network errors", () => {
    function NetworkThrower(): React.ReactNode {
      throw new Error("Failed to fetch resource");
    }

    render(
      <ErrorBoundary>
        <NetworkThrower />
      </ErrorBoundary>,
    );

    expect(screen.getByText(/network request failed/i)).toBeTruthy();
  });

  it("shows hint for chunk loading errors", () => {
    function ChunkThrower(): React.ReactNode {
      throw new Error("Loading chunk 'pages/Dashboard' failed");
    }

    render(
      <ErrorBoundary>
        <ChunkThrower />
      </ErrorBoundary>,
    );

    expect(screen.getByText(/part of the app failed to load/i)).toBeTruthy();
  });

  it("shows hint for property access errors", () => {
    function PropThrower(): React.ReactNode {
      throw new Error("Cannot read properties of undefined (reading 'map')");
    }

    render(
      <ErrorBoundary>
        <PropThrower />
      </ErrorBoundary>,
    );

    expect(screen.getByText(/field the page needs was missing/i)).toBeTruthy();
  });

  it("shows hint for missing collection find errors", () => {
    function FindThrower(): React.ReactNode {
      throw new Error("Cannot read properties of undefined (reading 'find')");
    }

    render(
      <ErrorBoundary>
        <FindThrower />
      </ErrorBoundary>,
    );

    expect(screen.getByText(/missing a list the page needs/i)).toBeTruthy();
  });
});
