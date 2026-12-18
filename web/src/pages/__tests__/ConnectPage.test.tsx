// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  invalidateQueries: vi.fn(),
  readOnly: false,
  // undefined: whoami doesn't say, as before it answers.
  admin: undefined as boolean | undefined,
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}));
vi.mock("@/lib/api", () => ({
  apiClient: { get: (path: string) => mocks.get(path), post: (path: string, body: unknown) => mocks.post(path, body) },
}));
vi.mock("@/hooks/kube-query/resource-hooks", () => ({
  useContexts: () => ({ data: [{ name: "colima" }, { name: "eks-prod" }, { name: "mk" }] }),
}));
vi.mock("@/components/fleet/useFleetData", () => ({ useFleetHealth: () => ({ data: undefined }) }));
vi.mock("@/hooks/cluster/useProblems", () => ({
  useClustersProblems: () => ({
    data: [
      { context: "colima", reachable: true, counts: { error: 0, warn: 0 }, problems: [] },
      { context: "eks-prod", reachable: true, counts: { error: 0, warn: 0 }, problems: [] },
      { context: "mk", reachable: false, error: "the cluster didn't answer", counts: { error: 0, warn: 0 }, problems: [] },
    ],
  }),
}));
vi.mock("@/hooks/security/usePermissions", () => ({ useWhoAmI: () => ({ data: { readOnly: mocks.readOnly, isAdmin: mocks.admin } }) }));
vi.mock("@/stores/appStore", () => ({
  useAppStore: (select: (s: { currentContext: string }) => unknown) => select({ currentContext: "colima" }),
}));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { error: vi.fn() } }));

import ConnectPage from "@/pages/ConnectPage";
import { useConnectStore } from "@/stores/connectStore";

// The server offers two of its methods here.
const methods = [
  { id: "kubeconfig", name: "Kubeconfig", description: "", icon: "file", fields: [{ name: "kubeconfig", label: "Kubeconfig YAML", type: "textarea", required: true }] },
  {
    id: "token", name: "Bearer Token", description: "", icon: "key",
    fields: [
      { name: "server", label: "API Server URL", type: "url", required: true },
      { name: "token", label: "Bearer Token", type: "password", required: true },
      { name: "name", label: "Connection Name", type: "text", required: false },
      { name: "namespace", label: "Default Namespace", type: "text", required: false },
      { name: "skipTLSVerify", label: "Skip TLS Verification", type: "checkbox", required: false },
    ],
  },
];

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{loc.search}</output>;
}

function renderPage(at = "/clusters?tab=add") {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <ConnectPage />
      <Where />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  useConnectStore.setState(useConnectStore.getInitialState(), true);
  vi.clearAllMocks();
  mocks.readOnly = false;
  mocks.admin = undefined;
  mocks.get.mockResolvedValue({ data: methods });
});

describe("ConnectPage", () => {
  it("counts clusters as All clusters does and lists only the ways the server offers", async () => {
    renderPage();
    expect(await screen.findByText(/KubeGlass has 3 clusters \(1 unreachable\), listed under/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "All clusters" }).getAttribute("href")).toBe("/clusters");

    const nav = screen.getByRole("navigation", { name: "Ways to add a cluster" });
    await waitFor(() => expect(nav.textContent).not.toContain("A list of clusters"));
    for (const way of ["Kubeconfig", "EKS, GKE or AKS", "API server and token", "In the cluster, with Helm"]) {
      expect(nav.textContent).toContain(way);
    }
    expect(screen.getByRole("textbox", { name: "Kubeconfig" })).toBeTruthy();
  });

  it("adds a cluster with a token, then points to All clusters", async () => {
    mocks.post.mockResolvedValue({
      data: { clusters: [{ name: "prod", displayName: "prod", server: "https://k8s.example.com", status: "connected" }], message: "Connected" },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "API server and token" }));
    expect(screen.getByTestId("where").textContent).toContain("method=token");

    fireEvent.change(await screen.findByLabelText("API server URL"), { target: { value: "https://k8s.example.com" } });
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "secret" } });
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "prod" } });
    fireEvent.click(screen.getByLabelText("Don't check the server's certificate"));
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(await screen.findByText("Added 1 cluster.")).toBeTruthy();
    expect(mocks.post).toHaveBeenCalledWith("/api/v1/connect/token", {
      server: "https://k8s.example.com", token: "secret", name: "prod", namespace: "", skipTLSVerify: true, caCert: "",
    });
    expect(screen.getByRole("link", { name: "Open All clusters" }).getAttribute("href")).toBe("/clusters");
    for (const key of [["contexts"], ["fleet", "health"], ["contexts-problems"]]) {
      expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: key });
    }
  });

  it("says which names were taken and what it saved instead", async () => {
    mocks.post.mockResolvedValue({
      data: {
        clusters: [{ name: "prod-2", displayName: "prod-2", server: "https://k8s.example.com", status: "connected" }],
        message: "Connected",
        renamed: [
          { context: "prod-2", kind: "context", from: "prod", to: "prod-2" },
          { context: "prod-2", kind: "cluster", from: "prod-cluster", to: "prod-cluster-2" },
          { context: "prod-2", kind: "user", from: "prod-user", to: "prod-user-2" },
        ],
      },
    });
    renderPage("/clusters?tab=add&method=token");
    fireEvent.change(await screen.findByLabelText("API server URL"), { target: { value: "https://k8s.example.com" } });
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "secret" } });
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "prod" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    const list = await screen.findByRole("list", { name: "Saved under other names" });
    expect(list.textContent).toContain("Context prod is saved as prod-2, since the kubeconfig has another context by that name.");
    expect(list.textContent).toContain("The cluster prod-cluster of prod-2 is saved as prod-cluster-2, since the kubeconfig has another cluster by that name.");
    expect(list.textContent).toContain("The user prod-user of prod-2 is saved as prod-user-2, since the kubeconfig has another user by that name.");
  });

  it("names what an import left out and how many weren't checked, in its own words, though some clusters came back", async () => {
    mocks.post.mockResolvedValue({
      data: {
        clusters: [{ name: "a", displayName: "a", server: "https://a.example", status: "connected" }],
        message: "Imported 1 cluster(s) (2 left out); 1 wasn't checked in time",
        unchecked: 1,
        warnings: [
          { code: "missing_cluster", context: "b", name: "nope", message: "context \"b\" names cluster \"nope\"" },
          { code: "unreadable", fileIndex: 2, detail: "yaml: line 3: mapping values are not allowed", message: "file 2: it isn't a kubeconfig" },
          { code: "missing_user", file: "edge.yaml", context: "c", name: "admin", message: "edge.yaml: context \"c\" names user \"admin\"" },
        ],
      },
    });
    renderPage("/clusters?tab=add&method=token");
    fireEvent.change(await screen.findByLabelText("API server URL"), { target: { value: "https://a.example" } });
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    const list = await screen.findByRole("list", { name: "Not imported" });
    expect(list.textContent).toContain("Context b names the cluster nope, which neither its file nor your kubeconfig has, so it wasn't imported.");
    expect(list.textContent).toContain("File 2 isn't a kubeconfig KubeGlass can read: yaml: line 3: mapping values are not allowed");
    expect(list.textContent).toContain("edge.yaml: context c names the user admin, which neither its file nor your kubeconfig has, so it wasn't imported.");
    expect(screen.getByText("1 cluster wasn't checked in time; it is checked when you open it.")).toBeTruthy();
    expect(screen.queryByText(/Imported 1 cluster\(s\)/)).toBeNull();
  });

  it("says why a context that pairs entries of its file and of the kubeconfig was left out", async () => {
    mocks.post.mockResolvedValue({
      data: {
        clusters: [],
        message: "Imported 0 cluster(s) (2 warnings)",
        warnings: [
          { code: "kubeconfig_user", context: "vendor", name: "admin", message: "context \"vendor\" pairs its file's cluster" },
          { code: "kubeconfig_cluster", fileIndex: 2, context: "staging-as-me", name: "staging", message: "context \"staging-as-me\" pairs cluster" },
        ],
      },
    });
    renderPage("/clusters?tab=add&method=token");
    fireEvent.change(await screen.findByLabelText("API server URL"), { target: { value: "https://a.example" } });
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    const list = await screen.findByRole("list", { name: "Not imported" });
    expect(list.textContent).toContain("Context vendor pairs a cluster from its file with the user admin from your kubeconfig, so it wasn't imported: KubeGlass sends your kubeconfig's credentials only to your kubeconfig's clusters.");
    expect(list.textContent).toContain("File 2: context staging-as-me pairs the cluster staging from your kubeconfig with a user from its file, so it wasn't imported: a context takes its cluster and its user both from its file or both from your kubeconfig.");
  });

  it("words why each cluster wasn't checked or didn't answer, from its code", async () => {
    mocks.post.mockResolvedValue({
      data: {
        clusters: [
          { name: "slow", displayName: "slow", server: "https://slow.example", status: "unknown", statusCode: "not_checked_plugin", statusSeconds: 11, statusMessage: "not checked: the kubeconfig's credential plugin didn't answer in 11 s" },
          { name: "down", displayName: "down", server: "https://down.example", status: "error", statusCode: "unreachable", statusDetail: "dial tcp: connection refused", statusMessage: "Nothing answered at https://down.example: dial tcp: connection refused" },
          { name: "odd", displayName: "odd", server: "https://odd.example", status: "error", statusCode: "something_new", statusMessage: "A reason this page doesn't know" },
        ],
        message: "Imported 3 cluster(s)",
      },
    });
    renderPage("/clusters?tab=add&method=token");
    fireEvent.change(await screen.findByLabelText("API server URL"), { target: { value: "https://a.example" } });
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(await screen.findByText(/not checked: its credential plugin didn't answer in 11 s/)).toBeTruthy();
    expect(screen.getByText(/nothing answered: dial tcp: connection refused/)).toBeTruthy();
    // A code this page has no words for shows the server's.
    expect(screen.getByText(/A reason this page doesn't know/)).toBeTruthy();
  });

  it("says when adding a cluster again replaced the credentials of the context it had made", async () => {
    mocks.post.mockResolvedValue({
      data: { clusters: [{ name: "prod", displayName: "prod", server: "https://k8s.example.com", status: "connected" }], message: "Connected", replaced: ["prod"] },
    });
    renderPage("/clusters?tab=add&method=token");
    fireEvent.change(await screen.findByLabelText("API server URL"), { target: { value: "https://k8s.example.com" } });
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(await screen.findByText("prod was already there for the same user at the same server, so its credentials were replaced.")).toBeTruthy();
  });

  // Every change under /api/v1/connect is for KubeGlass admins; the form
  // said so only after it had the token.
  it("says only admins can add clusters before a non-admin fills the form", async () => {
    mocks.admin = false;
    renderPage("/clusters?tab=add&method=token");
    expect(await screen.findByText("Only KubeGlass admins can add clusters. Ask one to add it.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("API server URL"), { target: { value: "https://k8s.example.com" } });
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "secret" } });
    const add = screen.getByRole<HTMLButtonElement>("button", { name: "Add" });
    expect(add.disabled).toBe(true);
    fireEvent.click(add);
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("says why it can't add clusters when KubeGlass is read-only", async () => {
    mocks.readOnly = true;
    renderPage("/clusters?tab=add&method=token");
    expect(await screen.findByText("KubeGlass is in read-only mode, so changes are turned off.")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add" }).disabled).toBe(true);
  });
});
