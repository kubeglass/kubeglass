// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock sonner toast - use vi.hoisted so factory can reference mockToast
const { mockToast } = vi.hoisted(() => {
  const mockToast = Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    loading: vi.fn().mockReturnValue("loading-id"),
    promise: vi.fn(),
    dismiss: vi.fn(),
  });
  return { mockToast };
});

vi.mock("sonner", () => ({
  toast: mockToast,
  Toaster: () => null,
}));

// Mock appStore
vi.mock("@/stores/appStore", () => ({
  useAppStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      toastPosition: "bottom-right",
      toastDuration: "normal",
    }),
  TOAST_DURATION_MS: {
    short: 3000,
    normal: 5000,
    long: 10000,
  },
}));

import { kubeToast } from "../Toast";

beforeEach(() => {
  vi.clearAllMocks();
});

// Basic toast types
describe("kubeToast basic types", () => {
  it("success calls toast.success with resolved duration", () => {
    kubeToast.success("Pod deleted");
    expect(mockToast.success).toHaveBeenCalledWith("Pod deleted", { duration: 5000 });
  });

  it("success with explicit duration overrides stored setting", () => {
    kubeToast.success("Pod deleted", 2000);
    expect(mockToast.success).toHaveBeenCalledWith("Pod deleted", { duration: 2000 });
  });

  it("error calls toast.error", () => {
    kubeToast.error("Failed");
    expect(mockToast.error).toHaveBeenCalledWith("Failed", expect.objectContaining({ duration: expect.any(Number) }));
  });

  it("warning calls toast.warning", () => {
    kubeToast.warning("Watch out");
    expect(mockToast.warning).toHaveBeenCalledWith("Watch out", expect.objectContaining({ duration: expect.any(Number) }));
  });

  it("info calls toast.info", () => {
    kubeToast.info("FYI");
    expect(mockToast.info).toHaveBeenCalledWith("FYI", expect.objectContaining({ duration: expect.any(Number) }));
  });
});

// Loading / Promise
describe("kubeToast loading & promise", () => {
  it("loading returns a toast ID", () => {
    mockToast.loading.mockReturnValue("loading-id");
    const id = kubeToast.loading("Loading…");
    expect(mockToast.loading).toHaveBeenCalledWith("Loading…", undefined);
    expect(id).toBe("loading-id");
  });

  it("loading with an id updates that toast", () => {
    kubeToast.loading("Step 2", "loading-id");
    expect(mockToast.loading).toHaveBeenCalledWith("Step 2", { id: "loading-id" });
  });

  it("promise passes through to sonner", () => {
    const p = Promise.resolve("ok");
    const msgs = { loading: "Loading…", success: "Done!", error: "Oh no" };
    kubeToast.promise(p, msgs);
    expect(mockToast.promise).toHaveBeenCalledWith(p, msgs);
  });
});

// Action toast
describe("kubeToast action", () => {
  it("calls toast with action config", () => {
    const onAction = vi.fn();
    kubeToast.action("Undo?", "Undo", onAction);
    expect(mockToast).toHaveBeenCalledWith("Undo?", {
      action: { label: "Undo", onClick: onAction },
    });
  });
});

// Dismiss
describe("kubeToast dismiss", () => {
  it("dismisses specific toast by ID", () => {
    kubeToast.dismiss("toast-42");
    expect(mockToast.dismiss).toHaveBeenCalledWith("toast-42");
  });

  it("dismisses all toasts when no ID given", () => {
    kubeToast.dismiss();
    expect(mockToast.dismiss).toHaveBeenCalledWith();
  });
});

// apiError - simple path (no requestId)
describe("kubeToast.apiError (simple)", () => {
  it("shows error with message from Error instance", () => {
    kubeToast.apiError("Load pods", new Error("timeout"));
    expect(mockToast.error).toHaveBeenCalledWith(
      "Load pods: timeout",
      expect.objectContaining({ duration: expect.any(Number) }),
    );
  });

  it("shows error with stringified non-Error", () => {
    kubeToast.apiError("Fetch", "something broke");
    expect(mockToast.error).toHaveBeenCalledWith(
      "Fetch: something broke",
      expect.objectContaining({ duration: expect.any(Number) }),
    );
  });

  it("uses serverMessage when available", () => {
    const err = { serverMessage: "rate limited" };
    kubeToast.apiError("API", err);
    expect(mockToast.error).toHaveBeenCalledWith(
      "API: rate limited",
      expect.objectContaining({ duration: expect.any(Number) }),
    );
  });
});

// apiError - structured path (with requestId)
describe("kubeToast.apiError (structured)", () => {
  // The toast said "bad request for deployments "web"" and showed the Go
  // source file; the API server's reason was only in the copied report.
  it("shows Kubernetes' reason under the message, and keeps the request id, source and duration behind Copy", () => {
    const err = {
      serverMessage: "bad request for deployments \"web\"",
      detail: "Deployment in version \"v1\" cannot be handled as a Deployment: json: cannot unmarshal string into Go struct field DeploymentSpec.spec.replicas of type int32",
      requestId: "req-123",
      source: "api/handlers_helpers.go:258",
      durationMs: 124,
    };
    kubeToast.apiError("Couldn't apply YAML changes", err);
    const [title, opts] = mockToast.error.mock.calls[0]! as [string, { description: { props: { text: string } }; action: { label: string } }];
    expect(title).toBe("Couldn't apply YAML changes: bad request for deployments \"web\"");
    expect(opts.description.props.text).toBe(err.detail);
    expect(JSON.stringify(opts.description.props)).not.toContain("req-123");
    expect(JSON.stringify(opts.description.props)).not.toContain("handlers_helpers.go");
    expect(opts.action.label).toBe("Copy");
  });

  it("has no description when the reason is already in the message, or there is none", () => {
    kubeToast.apiError("Save", { serverMessage: "Kyverno refused this change to deployments \"web\": label app is required", detail: "admission webhook \"validate.kyverno.svc-fail\" denied the request: label app is required", requestId: "r" });
    kubeToast.apiError("Get pod", { serverMessage: "not found", requestId: "req-1", source: "handler.go:42" });
    for (const call of mockToast.error.mock.calls) expect((call[1] as { description?: unknown }).description).toBeUndefined();
  });

  it("shows the reason without a request id too", () => {
    kubeToast.apiError("Save", { serverMessage: "bad request", detail: "spec.replicas: must be a number" });
    const opts = mockToast.error.mock.calls[0]![1] as { description: { props: { text: string } } };
    expect(opts.description.props.text).toBe("spec.replicas: must be a number");
  });

  it("copy action calls clipboard.writeText", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const err = {
      serverMessage: "fail",
      requestId: "req-789",
      toIssueReport: () => "formatted report",
    };
    kubeToast.apiError("Save", err);

    // Extract the onClick handler and call it
    const call = mockToast.error.mock.calls[0]!;
    const opts = call[1] as { action: { onClick: () => void } };
    opts.action.onClick();
    expect(writeText).toHaveBeenCalledWith("formatted report");
  });

  it("falls back to manual report when toIssueReport is not a function", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const err = {
      serverMessage: "gone",
      requestId: "req-abc",
      source: "cluster.go:5",
    };
    kubeToast.apiError("Delete", err);

    const call = mockToast.error.mock.calls[0]!;
    const opts = call[1] as { action: { onClick: () => void } };
    opts.action.onClick();
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining("req-abc"),
    );
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining("cluster.go:5"),
    );
  });
});
