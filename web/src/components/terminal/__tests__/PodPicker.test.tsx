// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { PodPicker } from "@/components/terminal/PodPicker";
import { changeDialogOpen } from "@/lib/key-scope";

const contextsData = [{ name: "dev-cluster", isCurrent: true }, { name: "lab-eu", isCurrent: false }];
const queries = vi.hoisted(() => [] as Array<{ queryKey: unknown[]; queryFn?: (ctx: { signal: AbortSignal }) => Promise<unknown>; enabled?: boolean }>);
const podsData = [
  {
    metadata: { name: "api-0", namespace: "default" },
    spec: { containers: [{ name: "app" }] },
    status: { phase: "Running" },
  },
  {
    metadata: { name: "web-0", namespace: "default", annotations: { "kubectl.kubernetes.io/default-container": "nginx" } },
    spec: { containers: [{ name: "sidecar" }, { name: "nginx" }] },
    status: { phase: "Running" },
  },
  {
    metadata: { name: "two-0", namespace: "default" },
    spec: { containers: [{ name: "a" }, { name: "b" }] },
    status: { phase: "Running" },
  },
  {
    metadata: { name: "done-0", namespace: "default" },
    spec: { containers: [{ name: "job" }] },
    status: { phase: "Succeeded" },
  },
];

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: (typeof queries)[number]) => {
    queries.push(opts);
    return { data: undefined };
  },
}));

vi.mock("@/components/ui", () => ({
  Select: ({
    value,
    onChange,
    placeholder,
    options,
  }: {
    value: string;
    onChange: (value: string) => void;
    placeholder?: string;
    options: Array<{ value: string; label: string }>;
  }) => (
    <select
      aria-label="Select cluster"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">{placeholder ?? "Select"}</option>
      {options.map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));

vi.mock("@/hooks/kube-query", () => ({
  useContexts: () => ({ data: contextsData }),
  usePods: () => ({ data: podsData }),
}));

const api = vi.hoisted(() => ({ get: vi.fn(async () => ({ data: [] })) }));
vi.mock("@/lib/api", () => ({
  addActAsParams: (p: URLSearchParams) => p,
  apiClient: api,
  P: encodeURIComponent,
}));

vi.mock("@/stores/terminalStore", () => ({
  useTerminalStore: (selector: (state: { recentConnections: unknown[] }) => unknown) =>
    selector({ recentConnections: [] }),
}));

describe("PodPicker", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: vi.fn(() => null),
    });
  });

  it("reads another cluster's pods there, with the request's cluster (the server reads ?cluster= on sockets only)", async () => {
    render(<PodPicker visible={true} namespace="default" onClose={() => {}} onSelectPod={() => {}} />);
    fireEvent.change(screen.getByRole("combobox", { name: "Select cluster" }), { target: { value: "lab-eu" } });
    const query = queries.findLast((q) => q.queryKey[0] === "cluster-pods" && q.enabled);
    await query!.queryFn!({ signal: new AbortController().signal });
    expect(api.get).toHaveBeenCalledWith("/api/v1/namespaces/default/pods", expect.objectContaining({ cluster: "lab-eu" }));
  });

  it("exposes an accessible dialog name and description", () => {
    render(
      <PodPicker
        visible={true}
        namespace="default"
        onClose={() => {}}
        onSelectPod={() => {}}
      />,
    );

    expect(screen.getByRole("dialog", { name: "Connect to pod" })).toBeInTheDocument();
    expect(screen.getByText("Search the running pods in default and open a shell in one.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close pod picker" })).toBeInTheDocument();
  });

  // It only picks a pod: the palette and the cluster switcher may open over it.
  it("holds no change", () => {
    render(<PodPicker visible={true} namespace="default" onClose={() => {}} onSelectPod={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Connect to pod" })).toBeInTheDocument();
    expect(changeDialogOpen()).toBe(false);
  });

  it("closes on backdrop click and Escape", () => {
    const onClose = vi.fn();
    const { container } = render(
      <PodPicker
        visible={true}
        namespace="default"
        onClose={onClose}
        onSelectPod={() => {}}
      />,
    );

    fireEvent.click((container.firstChild as HTMLElement).firstChild as HTMLElement);
    fireEvent.keyDown(screen.getByRole("textbox", { name: /Search pods/ }), { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(2);
  });

  // It covers the dock only: an Esc on the page above it (clearing the list's filter) is the page's.
  it("leaves an Esc from the page above the dock to the page", () => {
    const onClose = vi.fn();
    render(<><input aria-label="Filter Deployments" /><PodPicker visible namespace="default" onClose={onClose} onSelectPod={() => {}} /></>);
    fireEvent.keyDown(screen.getByLabelText("Filter Deployments"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    // From nothing after a click in it, the Esc is its own.
    fireEvent.pointerDown(screen.getByText("Search the running pods in default and open a shell in one."));
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("opens a pod with a default container in it, and asks for one when it names none", () => {
    const onSelectPod = vi.fn();
    render(<PodPicker visible namespace="default" onClose={() => {}} onSelectPod={onSelectPod} />);
    fireEvent.click(screen.getByRole("button", { name: /web-0/ }));
    expect(onSelectPod).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ name: "web-0" }) }), undefined, "dev-cluster");
    expect(screen.getByRole("button", { name: /→ nginx/ })).toHaveTextContent("default");
    onSelectPod.mockClear();
    fireEvent.click(screen.getByRole("button", { name: /two-0/ }));
    expect(onSelectPod).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "→ b" }));
    expect(onSelectPod).toHaveBeenCalledWith(expect.anything(), "b", "dev-cluster");
    // A finished pod has no shell to open.
    expect(screen.getByRole("button", { name: /done-0/ })).toBeDisabled();
  });

  it("for logs, opens any pod that has run with all its containers, and offers no other cluster", () => {
    const onSelectPod = vi.fn();
    render(<PodPicker visible namespace="default" purpose="logs" onClose={() => {}} onSelectPod={onSelectPod} />);
    expect(screen.getByRole("dialog", { name: "Logs of a pod" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /two-0/ }));
    expect(onSelectPod).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ name: "two-0" }) }), undefined, "dev-cluster");
    fireEvent.click(screen.getByRole("button", { name: /done-0/ }));
    expect(onSelectPod).toHaveBeenCalledTimes(2);
  });

  it("has no accessibility violations", async () => {
    const { container } = render(
      <PodPicker
        visible={true}
        namespace="default"
        onClose={() => {}}
        onSelectPod={() => {}}
      />,
    );

    expect(await axe(container)).toHaveNoViolations();
  });
});