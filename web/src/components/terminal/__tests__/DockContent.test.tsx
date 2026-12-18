// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The logs and YAML tabs of the dock: what they read, apply and say. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";
import type { TerminalSession } from "@/types/terminal";

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/contexts/CapabilityProfileContext", () => ({ useProfile: () => ({ canApplyResources: true }) }));
vi.mock("@/hooks/kube-query", () => ({
  usePods: () => ({
    isLoading: false,
    data: ["web-a", "web-b", "other"].map((name) => ({
      metadata: { name, creationTimestamp: "2026-10-01T00:00:00Z", ownerReferences: [{ kind: "ReplicaSet", name: name === "other" ? "x" : "web-5d", controller: true }] },
      status: { containerStatuses: [{ state: { running: {} } }] },
    })),
  }),
}));
// Monaco and the log viewer need a browser; these stand-ins show what they were given.
vi.mock("@/components/editor/YamlEditor", () => ({
  // Like the editor: edits make it dirty, and Discard or an Apply that worked make it clean.
  YamlEditor: ({ value, onDirtyChange, onApply, onDryRun, readOnly, readOnlyNote }: { value: string; onDirtyChange: (dirty: boolean) => void; onApply: (v: string, base: string) => Promise<unknown>; onDryRun: (v: string, base: string) => Promise<{ result?: string; error?: string }>; readOnly: boolean; readOnlyNote?: string }) => (
    <div>
      <pre data-testid="yaml">{value}</pre>
      <span>{readOnly ? "read-only" : "editable"}</span>
      {readOnlyNote && <p>{readOnlyNote}</p>}
      <button type="button" onClick={() => onDirtyChange(true)}>edit</button>
      <button type="button" onClick={() => onDirtyChange(false)}>discard</button>
      <button type="button" onClick={() => void onApply("edited: yes\n", value).then((ok) => { if (ok === true) onDirtyChange(false); })}>apply</button>
      <button type="button" onClick={() => void onDryRun("edited: yes\n", value).then((r) => { document.body.dataset.dry = r.result ?? r.error ?? ""; })}>dry run</button>
    </div>
  ),
}));
vi.mock("@/components/logs/LogViewer", () => ({
  LogViewer: ({ pods, container, label, cluster }: { pods: { metadata?: { name?: string } }[]; container?: string; label?: string; cluster?: string }) => (
    <div data-testid="logs" data-cluster={cluster ?? ""}>{[label ?? "", container ?? "*", ...pods.map((p) => p.metadata?.name)].join(" ")}</div>
  ),
}));

import { DockLogs } from "../DockLogs";
import { setDockTabUnsaved } from "../dockTabs";

/** Whether leaving the page asks first, as it does while a dock tab has edits not applied. */
function unloadAsks(): boolean {
  const e = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
}
import { DockYaml } from "../DockYaml";

const deployment = { kind: "Deployment", plural: "deployments", group: "apps", namespace: "shop", name: "web" };

function tab(type: TerminalSession["type"], extra: Partial<TerminalSession> = {}): TerminalSession {
  return { id: `t-${type}`, label: "x", clusterContext: "dev", clusterDisplayName: "dev", clusterColor: "#888", type, createdAt: 0, fontSize: 12, ...extra };
}

function show(node: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><MemoryRouter>{node}</MemoryRouter></QueryClientProvider>);
}

beforeEach(() => {
  api.get = vi.fn();
  api.put = vi.fn();
  useAppStore.setState({ currentContext: "dev", clusterMarks: {} } as never);
});
afterEach(() => {
  delete document.body.dataset.dry;
});

describe("DockYaml", () => {
  it("reads the object through its group and applies the edit to it", async () => {
    api.get.mockResolvedValue({ data: { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web", namespace: "shop" }, spec: { replicas: 2 } } });
    api.put.mockResolvedValue({});
    show(<DockYaml session={tab("yaml-edit", { object: deployment })} />);
    expect(await screen.findByTestId("yaml")).toHaveTextContent("replicas: 2");
    expect(api.get).toHaveBeenCalledWith("/api/v1/namespaces/shop/deployments/web?group=apps", expect.anything());
    expect(screen.getByText("editable")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open its page" })).toHaveAttribute("href", "/resources/deployments/shop/web?tab=yaml");

    // Edits not applied: closing the tab will ask, until they are discarded.
    fireEvent.click(screen.getByRole("button", { name: "edit" }));
    expect(unloadAsks()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "discard" }));
    expect(unloadAsks()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "edit" }));
    fireEvent.click(screen.getByRole("button", { name: "apply" }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith("/api/v1/namespaces/shop/deployments/web/yaml?group=apps", { yaml: "edited: yes\n", base: expect.stringContaining("kind: Deployment") }, { cluster: undefined }));
    await waitFor(() => expect(unloadAsks()).toBe(false));
  });

  it("keeps the editor and its edits while the object is read again from scratch (a cluster switch resets every query)", async () => {
    api.get.mockResolvedValue({ data: { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web", namespace: "shop" }, spec: { replicas: 2 } } });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><MemoryRouter><DockYaml session={tab("yaml-edit", { id: "t-reset", object: deployment })} /></MemoryRouter></QueryClientProvider>);
    await screen.findByTestId("yaml");
    fireEvent.click(screen.getByRole("button", { name: "edit" }));
    let answer: (v: unknown) => void = () => {};
    api.get.mockReturnValue(new Promise((r) => { answer = r; }));
    // The cache tells its observers on the next tick.
    await act(async () => { void qc.resetQueries(); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.getByTestId("yaml")).toHaveTextContent("replicas: 2");
    expect(unloadAsks()).toBe(true);
    await act(async () => { answer({ data: { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web", namespace: "shop" }, spec: { replicas: 3 } } }); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.getByTestId("yaml")).toHaveTextContent("replicas: 3");
    expect(unloadAsks()).toBe(true);
    setDockTabUnsaved("t-reset", false);
  });

  it("dry-runs through the server and shows what it would store", async () => {
    api.get.mockResolvedValue({ data: { kind: "Deployment", metadata: { name: "web" } } });
    api.put.mockResolvedValue({ data: { kind: "Deployment", metadata: { name: "web", generation: 3 } } });
    show(<DockYaml session={tab("yaml-edit", { object: deployment })} />);
    fireEvent.click(await screen.findByRole("button", { name: "dry run" }));
    await waitFor(() => expect(document.body.dataset.dry).toContain("generation: 3"));
    expect(api.put).toHaveBeenCalledWith("/api/v1/namespaces/shop/deployments/web/yaml?dryRun=true&group=apps", { yaml: "edited: yes\n", base: expect.stringContaining("kind: Deployment") }, { cluster: undefined });
  });

  it("on another cluster than the app shows, reads and applies to the tab's own cluster", async () => {
    useAppStore.setState({ currentContext: "lab" } as never);
    api.get.mockResolvedValue({ data: { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web", namespace: "shop" } } });
    api.put.mockResolvedValue({});
    show(<DockYaml session={tab("yaml-edit", { object: deployment })} />);
    await screen.findByTestId("yaml");
    expect(api.get).toHaveBeenCalledWith("/api/v1/namespaces/shop/deployments/web?group=apps", expect.objectContaining({ cluster: "dev" }));
    // Its page opens on dev, which the app switches to first.
    expect(screen.getByRole("link", { name: "Open its page" })).toHaveAttribute("href", "/resources/deployments/shop/web?tab=yaml&ctx=dev");
    fireEvent.click(screen.getByRole("button", { name: "apply" }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith("/api/v1/namespaces/shop/deployments/web/yaml?group=apps", { yaml: "edited: yes\n", base: expect.stringContaining("kind: Deployment") }, { cluster: "dev" }));
    expect(useAppStore.getState().currentContext).toBe("lab");
  });

  it("is read-only on a cluster the user marked read-only, the app's or not", async () => {
    useAppStore.setState({ currentContext: "lab", clusterMarks: { dev: { readOnly: true } } } as never);
    api.get.mockResolvedValue({ data: { kind: "Deployment", metadata: { name: "web" } } });
    show(<DockYaml session={tab("yaml-edit", { object: deployment })} />);
    expect(await screen.findByText("read-only")).toBeInTheDocument();
  });

  it("is read-only on an immutable ConfigMap, and says how to change it", async () => {
    api.get.mockResolvedValue({ data: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "settings", namespace: "shop" }, immutable: true, data: { LEVEL: "info" } } });
    show(<DockYaml session={tab("yaml-edit", { object: { kind: "ConfigMap", plural: "configmaps", group: "", namespace: "shop", name: "settings" } })} />);
    expect(await screen.findByText("read-only")).toBeInTheDocument();
    expect(screen.getByText("This ConfigMap is immutable, so its data can't be changed. To change it, delete it and create it again.")).toBeInTheDocument();
  });

  it("says when the object is gone", async () => {
    const { ApiError } = await import("@/lib/api");
    api.get.mockImplementation(async () => { throw new ApiError(404, "Not Found", { error: "not_found", message: "deployments.apps \"web\" not found" }); });
    show(<DockYaml session={tab("yaml-edit", { object: deployment })} />);
    expect(await screen.findByText("Deployment web is gone")).toBeInTheDocument();
  });
});

describe("DockLogs", () => {
  it("shows a pod's logs, in the container the tab names", async () => {
    api.get.mockResolvedValue({ data: { metadata: { name: "web-a" }, spec: { containers: [{ name: "app" }, { name: "proxy" }] } } });
    show(<DockLogs session={tab("pod-logs", { namespace: "shop", pod: "web-a", container: "proxy" })} />);
    expect(await screen.findByTestId("logs")).toHaveTextContent("proxy web-a");
    expect(api.get).toHaveBeenCalledWith("/api/v1/namespaces/shop/pods/web-a", { cluster: undefined });
    expect(screen.getByTestId("logs")).toHaveAttribute("data-cluster", "");
  });

  it("shows a workload's pods' logs, merged", () => {
    show(<DockLogs session={tab("workload-logs", { object: { kind: "ReplicaSet", plural: "replicasets", group: "apps", namespace: "shop", name: "web-5d" } })} />);
    expect(screen.getByTestId("logs")).toHaveTextContent("ReplicaSet web-5d * web-a web-b");
  });

  it("on another cluster, reads the pod and streams its logs from the tab's own cluster", async () => {
    useAppStore.setState({ currentContext: "lab" } as never);
    api.get.mockResolvedValue({ data: { metadata: { name: "web-a" }, spec: { containers: [{ name: "app" }] } } });
    show(<DockLogs session={tab("pod-logs", { namespace: "shop", pod: "web-a" })} />);
    expect(await screen.findByTestId("logs")).toHaveAttribute("data-cluster", "dev");
    expect(api.get).toHaveBeenCalledWith("/api/v1/namespaces/shop/pods/web-a", { cluster: "dev" });
  });

  // A Job whose pods were removed said none of its pods had started a container.
  it("says a workload runs no pods, rather than that none has started", () => {
    show(<DockLogs session={tab("workload-logs", { object: { kind: "Job", plural: "jobs", group: "batch", namespace: "shop", name: "failing-job" } })} />);
    expect(screen.getByText("The Job runs no pods now.")).toBeInTheDocument();
    expect(screen.queryByText(/has started a container/)).toBeNull();
  });

  it("on another cluster, finds a workload's pods there, not among the app's cluster's", async () => {
    useAppStore.setState({ currentContext: "lab" } as never);
    const owned = (name: string) => ({ metadata: { name, creationTimestamp: "2026-10-01T00:00:00Z", ownerReferences: [{ kind: "ReplicaSet", name: "web-5d", controller: true }] }, status: { containerStatuses: [{ state: { running: {} } }] } });
    api.get.mockResolvedValue({ data: [owned("web-dev-1")] });
    show(<DockLogs session={tab("workload-logs", { object: { kind: "ReplicaSet", plural: "replicasets", group: "apps", namespace: "shop", name: "web-5d" } })} />);
    expect(await screen.findByTestId("logs")).toHaveTextContent("ReplicaSet web-5d * web-dev-1");
    expect(screen.getByTestId("logs")).toHaveAttribute("data-cluster", "dev");
    expect(api.get).toHaveBeenCalledWith("/api/v1/namespaces/shop/pods", expect.objectContaining({ cluster: "dev" }));
  });
});
