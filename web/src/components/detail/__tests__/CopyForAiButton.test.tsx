// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";
import { useAppStore } from "@/stores/appStore";

const api = vi.hoisted(() => ({ get: vi.fn(), getText: vi.fn(), success: vi.fn(), error: vi.fn() }));

vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof ApiModule>()), apiClient: { get: api.get, getText: api.getText } }));
vi.mock("@/components/notifications/Toast", async (orig) => ({ ...(await orig<object>()), kubeToast: { success: api.success, error: api.error } }));
vi.mock("@/hooks/cluster/useProblems", async (orig) => ({ ...(await orig<object>()), useProblems: () => ({ data: undefined }) }));

import { CopyForAiButton } from "../CopyForAiButton";

const pod = {
  apiVersion: "v1", kind: "Pod",
  metadata: { name: "web-1", namespace: "shop", managedFields: [{ manager: "kubelet" }] },
  status: { phase: "Running", containerStatuses: [{ name: "app", restartCount: 4, ready: false }, { name: "sidecar", restartCount: 0, ready: true }] },
};

const backOff = {
  deduplicationKey: "b", type: "Warning", severity: "warning", reason: "BackOff", message: "Back-off restarting failed container app",
  namespace: "shop", involvedObject: { kind: "Pod", name: "web-1", namespace: "shop" }, firstSeen: "2026-12-17T09:00:00Z", lastSeen: "2026-12-17T09:30:00Z", count: 7, source: "kubelet",
};

let copied: ReturnType<typeof vi.fn>;
let before: PropertyDescriptor | undefined;

beforeEach(() => {
  copied = vi.fn((_text: string) => Promise.resolve());
  before = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  // writeText only, as in a browser without ClipboardItem: the text is copied once it is ready.
  Object.defineProperty(navigator, "clipboard", { value: { writeText: copied }, configurable: true });
  useAppStore.setState({ currentContext: "kind-dev" });
  api.get.mockResolvedValue({ data: [backOff] });
  api.getText.mockImplementation((url: string) => Promise.resolve(url.includes("previous=true") ? "starting\npanic: no DATABASE_URL\n" : ""));
});

afterEach(() => {
  if (before) Object.defineProperty(navigator, "clipboard", before);
  else Reflect.deleteProperty(navigator, "clipboard");
  useAppStore.setState({ currentContext: "" });
  vi.clearAllMocks();
});

describe("CopyForAiButton", () => {
  // The whole path: one click reads the events and the restarted container's last run, and copies them with the object.
  it("copies a pod's status, events, the last run of the container that restarted and its YAML, and says how much", async () => {
    render(<CopyForAiButton kind="Pod" name="web-1" namespace="shop" object={pod} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy for AI" }));
    await waitFor(() => expect(copied).toHaveBeenCalledTimes(1));
    const text = String(copied.mock.calls[0]?.[0]);

    expect(api.get).toHaveBeenCalledWith("/api/v1/events?involvedKind=Pod&involvedName=web-1&namespace=shop");
    // Only the container that restarted, from the run before, at most 50 lines.
    expect(api.getText).toHaveBeenCalledTimes(1);
    expect(api.getText).toHaveBeenCalledWith("/api/v1/namespaces/shop/pods/web-1/log?tailLines=50&container=app&previous=true");

    expect(text).toMatch(/^# Pod shop\/web-1\n/);
    expect(text).toContain("Cluster (kubeconfig context): kind-dev.");
    expect(text).toContain("Back-off restarting failed container app");
    expect(text).toContain("panic: no DATABASE_URL");
    expect(text).toContain("## YAML (without managedFields)");
    expect(text).not.toContain("managedFields:");
    await waitFor(() => expect(api.success).toHaveBeenCalledWith(expect.stringMatching(/^Copied .+ of Markdown for an AI chat, with 1 event and log lines from 1 container\.$/)));
  });

  // A Secret's values must never reach an AI provider.
  it("copies a Secret's keys and none of its values", async () => {
    const secret = { apiVersion: "v1", kind: "Secret", metadata: { name: "db", namespace: "shop" }, data: { password: "aHVudGVyMg==" } };
    api.get.mockResolvedValue({ data: [] });
    render(<CopyForAiButton kind="Secret" name="db" namespace="shop" object={secret} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy for AI" }));
    await waitFor(() => expect(copied).toHaveBeenCalledTimes(1));
    const text = String(copied.mock.calls[0]?.[0]);
    expect(text).toContain("Keys: password.");
    expect(text).not.toContain("aHVudGVyMg");
    expect(api.getText).not.toHaveBeenCalled();
  });

  // Events and logs that can't be read leave the copy without them; they don't stop it.
  it("copies without the events when they can't be read", async () => {
    api.get.mockRejectedValue(new Error("forbidden"));
    render(<CopyForAiButton kind="Pod" name="web-1" namespace="shop" object={pod} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy for AI" }));
    await waitFor(() => expect(api.success).toHaveBeenCalledWith(expect.stringContaining("with 0 events and log lines from 1 container.")));
    expect(api.error).not.toHaveBeenCalled();
  });

  it("says it couldn't copy when the clipboard refuses", async () => {
    copied.mockRejectedValue(new Error("denied"));
    Object.defineProperty(document, "execCommand", { value: () => false, configurable: true });
    render(<CopyForAiButton kind="Pod" name="web-1" namespace="shop" object={pod} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy for AI" }));
    await waitFor(() => expect(api.error).toHaveBeenCalledWith("Couldn't copy to the clipboard"));
    expect(api.success).not.toHaveBeenCalled();
    Reflect.deleteProperty(document, "execCommand");
  });

  it("has nothing to copy without the object", () => {
    render(<CopyForAiButton kind="Pod" name="web-1" namespace="shop" object={undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy for AI" }));
    expect(api.get).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Copy for AI" })).toHaveAttribute("aria-disabled", "true");
  });
});
