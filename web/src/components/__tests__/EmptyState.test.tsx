// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tests for EmptyState, NoResults, ConnectionError, and ServerError components.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

vi.mock("@/lib/api", () => {
  class ApiError extends Error {
    override readonly name = "ApiError" as const;
    readonly errorCode = "";
    readonly requestId = "";
    readonly source = "";
    readonly detail = "";
    readonly serverMessage = "";
    readonly durationMs = 0;
    constructor(
      public readonly status: number,
      public readonly statusText: string,
      public readonly body: unknown,
    ) {
      super(`API Error ${status}: ${statusText}`);
    }
  }
  return {
    isDemoMode: () => false,
    apiClient: { put: vi.fn(), delete: vi.fn(), post: vi.fn(), get: vi.fn() },
    P: (s: string | undefined | null) => encodeURIComponent(s ?? ""),
    BASE_URL: "",
    ApiError,
  };
});

import { CardSkeleton, ConnectionError, EmptyState, LargeDatasetNotice, NoResults, PageSkeleton, ServerError } from "../shared/EmptyState";

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
}

beforeEach(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: vi.fn(() => null),
  });
});

describe("EmptyState", () => {
  it("renders title", () => {
    render(<EmptyState title="No items" />);
    expect(screen.getByText("No items")).toBeTruthy();
  });

  it("renders description when provided", () => {
    render(<EmptyState title="T" description="Some helpful text" />);
    expect(screen.getByText("Some helpful text")).toBeTruthy();
  });

  it("omits description when not provided", () => {
    const { container } = render(<EmptyState title="T" />);
    expect(container.querySelectorAll("p").length).toBe(0);
  });

  it("renders action button", () => {
    const onClick = vi.fn();
    render(
      <EmptyState
        title="T"
        action={{ label: "Create", onClick }}
      />
    );
    const btn = screen.getByText("Create");
    expect(btn).toBeTruthy();
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("renders secondary action button", () => {
    const onPrimary = vi.fn();
    const onSecondary = vi.fn();
    render(
      <EmptyState
        title="T"
        action={{ label: "Primary", onClick: onPrimary }}
        secondaryAction={{ label: "Secondary", onClick: onSecondary }}
      />
    );
    fireEvent.click(screen.getByText("Secondary"));
    expect(onSecondary).toHaveBeenCalledOnce();
  });

  it("has role=status for accessibility", () => {
    render(<EmptyState title="T" />);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("applies compact styling", () => {
    const { container } = render(<EmptyState title="T" compact />);
    const wrapper = container.firstElementChild;
    expect(wrapper?.className).toContain("py-4");
  });
  it("renders action button with primary variant", () => {
    const onClick = vi.fn();
    render(
      <EmptyState
        title="T"
        action={{ label: "Create", onClick, variant: "primary" }}
      />,
    );
    const btn = screen.getByText("Create");
    expect(btn.className).toContain("kg-btn-primary");
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("renders custom icon", () => {
    const { container } = render(
      <EmptyState
        title="T"
        icon={<span data-testid="custom-icon">★</span>}
      />,
    );
    expect(screen.getByTestId("custom-icon")).toBeTruthy();
    // Default Inbox icon should not render
    expect(container.querySelector(".lucide-inbox")).toBeNull();
  });

  it("renders children content", () => {
    render(
      <EmptyState title="T">
        <p>Extra info</p>
      </EmptyState>,
    );
    expect(screen.getByText("Extra info")).toBeTruthy();
  });

  it("applies custom className", () => {
    const { container } = render(<EmptyState title="T" className="my-custom" />);
    expect(container.firstElementChild?.className).toContain("my-custom");
  });
});

describe("LargeDatasetNotice", () => {
  it("returns null when count < 1000", () => {
    const { container } = render(<LargeDatasetNotice count={999} type="pods" />);
    expect(container.firstChild).toBeNull();
  });

  it("renders notice when count >= 1000", () => {
    render(<LargeDatasetNotice count={1500} type="pods" />);
    expect(screen.getByText(/1,500/)).toBeTruthy();
    expect(screen.getByText(/pods loaded/)).toBeTruthy();
  });

  it("renders exactly at 1000 threshold", () => {
    render(<LargeDatasetNotice count={1000} type="events" />);
    expect(screen.getByText(/1,000/)).toBeTruthy();
    expect(screen.getByText(/events loaded/)).toBeTruthy();
  });
});

describe("PageSkeleton", () => {
  it("renders with default rows", () => {
    const { container } = render(<PageSkeleton />);
    expect(screen.getByRole("status")).toBeTruthy();
    // Default is 8 rows
    const rows = container.querySelectorAll(".border-b.border-border");
    expect(rows.length).toBeGreaterThanOrEqual(8);
  });

  it("renders with custom row count", () => {
    const { container } = render(<PageSkeleton rows={3} />);
    const wrapper = container.querySelector('[aria-label="Loading"]');
    expect(wrapper).toBeTruthy();
  });
});

describe("CardSkeleton", () => {
  it("renders default number of lines", () => {
    const { container } = render(<CardSkeleton />);
    expect(screen.getByRole("status")).toBeTruthy();
    const skeletons = container.querySelectorAll(".kg-skeleton");
    expect(skeletons.length).toBe(3); // default lines=3
  });

  it("renders custom number of lines", () => {
    const { container } = render(<CardSkeleton lines={5} />);
    const skeletons = container.querySelectorAll(".kg-skeleton");
    expect(skeletons.length).toBe(5);
  });
});

describe("NoResults", () => {
  it("shows the query in the description", () => {
    render(<NoResults query="test-pod" onClear={() => {}} />, { wrapper: createWrapper() });
    expect(screen.getByText(/test-pod/)).toBeTruthy();
  });

  it("calls onClear when Clear filter is clicked", () => {
    const onClear = vi.fn();
    render(<NoResults query="x" onClear={onClear} />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByText("Clear filter"));
    expect(onClear).toHaveBeenCalledOnce();
  });
});

describe("ConnectionError", () => {
  it("renders default message", () => {
    render(<ConnectionError />);
    expect(screen.getByText("Waiting for connection")).toBeTruthy();
    expect(screen.getByText(/can't reach the backend server or your kubernetes cluster right now/i)).toBeTruthy();
  });

  it("renders custom message", () => {
    render(<ConnectionError message="Cluster unreachable" />);
    expect(screen.getByText("Cluster unreachable")).toBeTruthy();
  });

  it("renders Retry button when onRetry is provided", () => {
    const onRetry = vi.fn();
    render(<ConnectionError onRetry={onRetry} />);
    fireEvent.click(screen.getByText("Retry now"));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("omits Retry button when onRetry is not provided", () => {
    render(<ConnectionError />);
    expect(screen.queryByText("Retry now")).toBeNull();
  });
});

describe("ServerError", () => {
  it("renders default message", () => {
    render(<ServerError />);
    expect(screen.getByText("Request failed")).toBeTruthy();
  });

  it("renders custom error", () => {
    render(<ServerError error="HTTP 500" />);
    expect(screen.getByText("HTTP 500")).toBeTruthy();
  });

  it("renders Try again button when onRetry provided", () => {
    const onRetry = vi.fn();
    render(<ServerError onRetry={onRetry} />);
    fireEvent.click(screen.getByText("Try again"));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});

// Accessibility audits (vitest-axe)

describe("Accessibility", () => {
  it("EmptyState has no a11y violations", async () => {
    const { container } = render(
      <EmptyState
        title="No pods found"
        description="Try a different namespace."
        action={{ label: "Refresh", onClick: () => {} }}
      />
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("NoResults has no a11y violations", async () => {
    const { container } = render(
      <NoResults query="test" onClear={() => {}} />,
      { wrapper: createWrapper() },
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("ConnectionError has no a11y violations", async () => {
    const { container } = render(
      <ConnectionError onRetry={() => {}} />
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("ServerError has no a11y violations", async () => {
    const { container } = render(
      <ServerError error="HTTP 500" onRetry={() => {}} />
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
