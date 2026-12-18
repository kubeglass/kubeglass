// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import { forgetRetries } from "@/lib/auto-retries";
import { useAppStore } from "@/stores/appStore";

import { QueryError } from "../QueryError";

// Helpers

/** An ApiError as apiClient throws it, with the server's error body. */
function apiErr(status: number, body?: { message?: string; error?: string; requestId?: string; source?: string }) {
  return new ApiError(status, "", body ? { error: "", message: "", ...body } : undefined);
}

function resetStore() {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState(), true);
}

beforeEach(() => {
  resetStore();
  forgetRetries();
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: vi.fn(() => null),
  });
});

afterEach(() => {
  vi.useRealTimers();
});

// Status categorization
describe("QueryError status categorization", () => {
  it("shows offline-aware recovery guidance when the backend is down", () => {
    resetStore();
    useAppStore.setState({ backendHealthy: false });

    render(<QueryError error={apiErr(503)} onRetry={() => {}} />);

    expect(screen.getByText(/waiting for connection/i)).toBeTruthy();
    expect(screen.getByText(/comes back by itself when the connection returns/i)).toBeTruthy();
  });

  it("says the cause as the lists do, from plainError", () => {
    render(<QueryError error={apiErr(502)} />);
    expect(screen.getByRole("heading", { name: "Can't reach the cluster" })).toBeTruthy();
    expect(screen.getByText("The cluster's API server didn't answer.")).toBeTruthy();
  });

  it("says KubeGlass can't reach its server when fetch got no answer", () => {
    render(<QueryError error={new TypeError("Failed to fetch")} />);
    expect(screen.getByRole("heading", { name: "Can't reach the cluster" })).toBeTruthy();
    expect(screen.getByText("KubeGlass can't reach its server.")).toBeTruthy();
  });

  it("says the cluster refused the kubeconfig's credentials for a 401, and offers to ask again", () => {
    render(<QueryError error={apiErr(401)} onRetry={() => {}} />);
    expect(screen.getByText("Authentication required")).toBeTruthy();
    expect(screen.getByText(/^The cluster refused the kubeconfig's credentials\./)).toBeTruthy();
    expect(screen.queryByText(/Sign in again/)).toBeNull();
    expect(screen.getByRole("button", { name: /Try again|Retry/ })).toBeTruthy();
  });

  it("says what to do about a 403, naming the settings section as it is called", () => {
    render(<QueryError error={apiErr(403)} />);
    expect(screen.getByRole("heading", { name: "Access denied" })).toBeTruthy();
    expect(screen.getByText(/isn't allowed to read this\. .*Settings › Clusters › Allowed namespaces/)).toBeTruthy();
  });

  it("blames Act As or the token for a 403 they cause, not the namespaces the user may read", () => {
    const headings = { failed: "Couldn't load Pod web-1", forbidden: "You don't have access to Pod web-1" };
    const { unmount } = render(<QueryError error={apiErr(403, { error: "act_as_forbidden", message: "not allowed to act as this identity: \"ops\"" })} headings={headings} />);
    expect(screen.getByRole("heading", { name: "Couldn't load Pod web-1" })).toBeTruthy();
    expect(screen.getByText("You may not act as the user or groups you picked in Act As on this cluster.")).toBeTruthy();
    expect(screen.queryByText(/Allowed namespaces/)).toBeNull();
    unmount();
    render(<QueryError error={apiErr(403, { error: "token_other_cluster", message: "the token you signed in with is for another cluster (a, not b)" })} headings={headings} />);
    expect(screen.getByText("You signed in with a token for another cluster, and it only works there.")).toBeTruthy();
    expect(screen.queryByText(/Allowed namespaces/)).toBeNull();
  });

  it("gives the server's own words for a 4xx, and its status in the details", () => {
    render(<QueryError error={apiErr(422, { message: "the label selector is invalid" })} />);
    expect(screen.getByRole("heading", { name: "Failed to load" })).toBeTruthy();
    expect(screen.getByText("The server said: the label selector is invalid")).toBeTruthy();
    expect(screen.getByText("HTTP 422")).toBeTruthy();
  });

  it("says the cluster doesn't have what a list asked for, for a 404", () => {
    render(<QueryError error={apiErr(404)} />);
    expect(screen.getByRole("heading", { name: "Failed to load" })).toBeTruthy();
    expect(screen.getByText("The cluster doesn't have it.")).toBeTruthy();
  });

  it("is the page's h1 when it stands for the page, and a section's h3 otherwise", () => {
    const { unmount } = render(<QueryError page error={apiErr(500)} headings={{ failed: "Couldn't load the namespaces" }} />);
    const heading = screen.getByRole("heading", { name: "Couldn't load the namespaces" });
    expect(heading.tagName).toBe("H1");
    const size = heading.className;
    unmount();
    render(<QueryError error={apiErr(500)} headings={{ failed: "Couldn't load the namespaces" }} />);
    const section = screen.getByRole("heading", { name: "Couldn't load the namespaces" });
    expect(section.tagName).toBe("H3");
    // It looks the same either way.
    expect(section.className).toBe(size);
  });

  it("says an object that is gone doesn't exist, with no Try again, no server file and line, and the way out", () => {
    render(<QueryError object error={apiErr(404, { source: "api/handlers_helpers.go:208", error: "not_found", message: "pods \"web-1\" not found" })} onRetry={() => {}} headings={{ failed: "Couldn't load Pod web-1", notFound: "Pod web-1 doesn't exist" }} action={<a href="/resources/pods">Back to Pods</a>} />);
    expect(screen.getByRole("heading", { name: "Pod web-1 doesn't exist" })).toBeInTheDocument();
    expect(screen.getByText(/It was deleted/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Try again|Retry/ })).toBeNull();
    expect(screen.queryByText(/handlers_helpers/)).toBeNull();
    expect(screen.queryByText("Details")).toBeNull();
    expect(screen.getByRole("link", { name: "Back to Pods" })).toBeInTheDocument();
  });

  // A node or a ClusterRole has no namespace to have been "never in".
  it("says a cluster-scoped object that is gone was never in this cluster, without a namespace", () => {
    render(<QueryError object="cluster" error={apiErr(404, { error: "not_found", message: "nodes \"n9\" not found" })} headings={{ failed: "Couldn't load Node n9", notFound: "Node n9 doesn't exist" }} />);
    expect(screen.getByText("It was deleted, or it was never in this cluster.")).toBeInTheDocument();
    expect(screen.queryByText(/namespace/)).toBeNull();
  });

  it("calls a 500 a server error", () => {
    render(<QueryError error={apiErr(500)} />);
    expect(screen.getByRole("heading", { name: "Server error" })).toBeTruthy();
    expect(screen.getByText("The request failed with HTTP 500.")).toBeTruthy();
  });

  it("gives an error that isn't the server's as it is", () => {
    render(<QueryError error={new Error("boom")} />);
    expect(screen.getByRole("heading", { name: "Failed to load" })).toBeTruthy();
    expect(screen.getByText("boom")).toBeTruthy();
  });

  it("uses a page's own sentences as they are, with the cause under them", () => {
    const headings = { failed: "Couldn't load the workloads", forbidden: "You don't have access to the workloads in shop" };
    const { unmount } = render(<QueryError error={apiErr(403)} headings={headings} />);
    expect(screen.getByRole("heading", { name: "You don't have access to the workloads in shop" })).toBeTruthy();
    expect(screen.queryByText(/access denied/i)).toBeNull();
    unmount();

    render(<QueryError error={apiErr(422, { message: "the label selector is invalid" })} headings={headings} />);
    expect(screen.getByRole("heading", { name: "Couldn't load the workloads" })).toBeTruthy();
    expect(screen.getByText(/the label selector is invalid/, { selector: "p" })).toBeTruthy();
  });

  it("uses the failed sentence for any status when there's no other", () => {
    for (const status of [403, 404, 500, 503]) {
      const { unmount } = render(<QueryError error={apiErr(status)} headings={{ failed: "Couldn't load the namespaces" }} />);
      expect(screen.getByRole("heading", { name: "Couldn't load the namespaces" }), String(status)).toBeTruthy();
      unmount();
    }
  });
});

// Retry button
describe("QueryError retry button", () => {
  it("auto-retries once for retryable errors when the backend is healthy", () => {
    useAppStore.setState({ backendHealthy: true });
    vi.useFakeTimers();

    const onRetry = vi.fn();
    render(<QueryError error={apiErr(503)} onRetry={onRetry} />);

    expect(screen.getByText(/retrying in 5s/i)).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(6000);
    });

    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("doesn't auto-retry a failure again when the page shows loading and then a new QueryError for it", () => {
    useAppStore.setState({ backendHealthy: true });
    vi.useFakeTimers();
    const onRetry = vi.fn();
    const first = render(<QueryError error={apiErr(503, { message: "the cluster's API server didn't answer" })} onRetry={onRetry} headings={{ failed: "Couldn't load the pods" }} />);
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    // The page asked again, showed loading, and the answer failed the same way.
    first.unmount();
    render(<QueryError error={apiErr(503, { message: "the cluster's API server didn't answer" })} onRetry={onRetry} headings={{ failed: "Couldn't load the pods" }} />);
    expect(screen.getByText("Automatic retry already ran. You can try again yourself.")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  // An API server's 502 reads the same on every cluster: a retry on one held back the retry on the next.
  it("auto-retries the same words again on another cluster or as another user under Act As", () => {
    useAppStore.setState({ backendHealthy: true, currentContext: "east" });
    vi.useFakeTimers();
    const onRetry = vi.fn();
    const failure = () => <QueryError error={apiErr(502, { error: "api_unavailable", message: "Kubernetes API server is temporarily unavailable" })} onRetry={onRetry} />;
    const first = render(failure());
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    first.unmount();

    act(() => { useAppStore.setState({ currentContext: "west" }); });
    const second = render(failure());
    expect(screen.getByText(/retrying in 5s/i)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(onRetry).toHaveBeenCalledTimes(2);

    // Act As starting under a mounted error is a new scope too.
    act(() => { useAppStore.setState({ impersonation: { user: "jane", groups: ["dev"] } }); });
    expect(screen.getByText(/retrying in 5s/i)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(onRetry).toHaveBeenCalledTimes(3);
    second.unmount();
  });

  it("auto-retries the same failure again after a while", () => {
    useAppStore.setState({ backendHealthy: true });
    vi.useFakeTimers();
    const onRetry = vi.fn();
    const first = render(<QueryError error={apiErr(503)} onRetry={onRetry} />);
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    first.unmount();
    act(() => {
      vi.advanceTimersByTime(2 * 60_000);
    });
    render(<QueryError error={apiErr(503)} onRetry={onRetry} />);
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("does not auto-retry non-retryable errors", () => {
    useAppStore.setState({ backendHealthy: true });
    vi.useFakeTimers();

    const onRetry = vi.fn();
    render(<QueryError error={apiErr(403)} onRetry={onRetry} />);

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(onRetry).not.toHaveBeenCalled();
  });

  it("shows retry button when onRetry is provided", () => {
    render(<QueryError error={new Error("fail")} onRetry={() => {}} />);
    expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
  });

  it("does not show retry button when onRetry is omitted", () => {
    render(<QueryError error={new Error("fail")} />);
    expect(screen.queryByRole("button", { name: /try again/i })).toBeNull();
  });

  it("calls onRetry when retry button is clicked", () => {
    const onRetry = vi.fn();
    render(<QueryError error={new Error("fail")} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

// Copy for Issue button
describe("QueryError copy button", () => {
  it("shows copy button in normal mode", () => {
    render(<QueryError error={new Error("fail")} />);
    expect(screen.getByRole("button", { name: /copy details for a bug report/i })).toBeTruthy();
  });

  it("hides copy button in compact mode", () => {
    render(<QueryError error={new Error("fail")} compact />);
    expect(screen.queryByRole("button", { name: /copy details for a bug report/i })).toBeNull();
  });

  it("copies formatted error to clipboard on click", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(<QueryError error={new Error("a bug")} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /copy details for a bug report/i }));
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]![0]).toContain("a bug");
  });
});

// Reference line (requestId, source, errorCode)
describe("QueryError reference line", () => {
  it("shows reference info when error has requestId", () => {
    const err = apiErr(500, { requestId: "abc-123", error: "not_found", source: "handler.go:42" });
    render(<QueryError error={err} />);
    expect(screen.getByText(/ref:abc-123/)).toBeTruthy();
    expect(screen.getByText(/not_found/)).toBeTruthy();
    expect(screen.getByText(/handler\.go:42/)).toBeTruthy();
  });

  // Who can's refusal showed "forbidden · ref:… · api/rbac_handlers.go:429" below a closed Details.
  it("keeps the reference line inside Details, with what the server said", () => {
    const err = apiErr(403, { requestId: "abc-123", error: "forbidden", source: "api/rbac_handlers.go:429", message: "your Kubernetes permissions do not allow listing the bindings" });
    render(<QueryError error={err} onRetry={() => {}} />);
    const ref = screen.getByText(/ref:abc-123/);
    expect(ref.closest("details")).toBeTruthy();
    // A refusal asking again won't change: Try again is there, but not the main button.
    expect(screen.getByRole("button", { name: "Try again" })).not.toHaveClass("kg-btn-primary");
  });

  it("does not show reference line for plain errors", () => {
    render(<QueryError error={new Error("plain")} />);
    expect(screen.queryByText(/ref:/)).toBeNull();
  });
});

// Compact variant
describe("QueryError compact mode", () => {
  it("renders in compact mode with smaller padding", () => {
    const { container } = render(<QueryError error={new Error("fail")} compact />);
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.className).toContain("py-8");
  });

  it("renders in normal mode with larger padding", () => {
    const { container } = render(<QueryError error={new Error("fail")} />);
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.className).toContain("py-16");
  });
});

// Accessibility
describe("QueryError accessibility", () => {
  it("has role=alert", () => {
    render(<QueryError error={new Error("fail")} />);
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("hides icon from screen readers", () => {
    const { container } = render(<QueryError error={new Error("fail")} />);
    const iconContainer = container.querySelector('[aria-hidden="true"]');
    expect(iconContainer).toBeTruthy();
  });
});

// "Retrying in 5s." to "1s." was a live region that changed every second.
describe("QueryError for a screen reader", () => {
  it("says once that it retries in 5 seconds, while the countdown ticks out of its hearing", () => {
    useAppStore.setState({ backendHealthy: true });
    vi.useFakeTimers();
    const { container } = render(<QueryError error={apiErr(503)} onRetry={() => {}} />);
    const heard = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const copy = container.cloneNode(true) as Element;
      copy.querySelectorAll("[aria-hidden=true]").forEach((n) => n.remove());
      heard.add(copy.textContent ?? "");
      act(() => { vi.advanceTimersByTime(1000); });
    }
    expect(heard.size).toBe(1);
    expect([...heard][0]).toContain("Retrying automatically in 5 seconds.");
    expect(screen.getByText(/retrying in 1s/i)).toBeInTheDocument();
  });

  // A refusal is the cluster's rules, not a KubeGlass bug.
  it("offers no bug report for a 403", () => {
    render(<QueryError error={new ApiError(403, "Forbidden", { error: "forbidden", message: "pods is forbidden" })} onRetry={() => {}} />);
    expect(screen.queryByRole("button", { name: /bug report/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Try again/ })).toBeInTheDocument();
  });
});
