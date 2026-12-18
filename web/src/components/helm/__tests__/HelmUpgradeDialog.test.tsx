// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { HelmRelease } from "@/types/helm";

// A textarea stands in for Monaco.
vi.mock("@/components/editor/lazyMonaco", () => ({
  MonacoEditor: ({ value, onChange, options }: { value: string; onChange?: (v: string) => void; options?: { ariaLabel?: string; readOnly?: boolean } }) => (
    <textarea aria-label={options?.ariaLabel ?? "editor"} value={value} readOnly={options?.readOnly} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

const { put, toast, repos, state } = vi.hoisted(() => ({
  put: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
  repos: { withChart: [] as { name: string; url: string }[] },
  state: { versionsFor: "" },
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { put, get: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));
vi.mock("@/hooks/operations/useHelmCatalog", () => ({
  useHelmRepos: (chart?: string) => ({ data: chart ? repos.withChart : [] }),
}));
vi.mock("@/hooks/kube-query", () => ({
  useHelmReleaseValues: () => ({ data: { installCRDs: true, replicaCount: 1 } }),
  useHelmRelease: () => ({ data: { notes: "", manifest: "---\n# Source: cert-manager/templates/deployment.yaml\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: certs\n  namespace: cert-manager\nspec:\n  replicas: 1\n" } }),
}));
vi.mock("@/hooks/operations/useHelmCharts", () => ({
  useChartVersions: (repoURL: string) => {
    state.versionsFor = repoURL;
    return { data: [
      { version: "v1.17.0-alpha.1", prerelease: true },
      { version: "v1.16.0", appVersion: "v1.16.0" },
      { version: "v1.15.0", appVersion: "v1.15.0" },
    ], isLoading: false };
  },
  useChartValues: (_r: string, _c: string, version: string) => ({ data: { version, values: `# Install the CRDs\ninstallCRDs: false\nreplicaCount: ${version === "v1.15.0" ? 2 : 1}\n` } }),
  useChartReadme: () => ({ data: undefined, isLoading: false }),
}));

import { HelmUpgradeDialog } from "../HelmUpgradeDialog";
import { useHelmOperations } from "../operations";

const release: HelmRelease = {
  name: "certs", namespace: "cert-manager", revision: 3, updated: "", status: "deployed",
  chart: "cert-manager-v1.15.0", appVersion: "v1.15.0",
};

function renderDialog(props: { initialVersion?: string; initialRepoURL?: string } = {}) {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <HelmUpgradeDialog release={release} open onClose={onClose} {...props} />
    </QueryClientProvider>,
  );
  return onClose;
}

const body = () => put.mock.calls.at(-1)?.[1] as Record<string, unknown>;
const version = () => screen.getByRole("combobox", { name: "Version" });

describe("HelmUpgradeDialog", () => {
  beforeEach(() => {
    localStorage.clear();
    useHelmOperations.setState({ ops: {} });
    put.mockReset();
    for (const f of Object.values(toast)) f.mockReset();
    repos.withChart = [];
  });

  it("starts from the release's chart, the chart's usual repository and its newest stable version", async () => {
    renderDialog();
    expect(screen.getByLabelText("Chart")).toHaveValue("cert-manager");
    expect(screen.getByLabelText("Repository")).toHaveValue("https://charts.jetstack.io");
    expect(version()).toHaveValue("v1.16.0");
    // Short enough for the closed select; the selected version's app version is under it.
    expect(within(version()).getByRole("option", { name: "v1.15.0 · installed" })).toBeInTheDocument();
    expect(screen.getByText("app v1.16.0")).toBeInTheDocument();
    expect(screen.getByLabelText("The release's values")).toHaveValue("installCRDs: true\nreplicaCount: 1\n");
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("starts from a repository on the server that has the chart, or the one last used", () => {
    repos.withChart = [{ name: "mine", url: "https://charts.internal/stable" }];
    renderDialog();
    expect(screen.getByLabelText("Repository")).toHaveValue("https://charts.internal/stable");
  });

  it("starts at the update the releases list offered", () => {
    localStorage.setItem("kg-helm-chart-repo:cert-manager", "oci://registry.internal/charts");
    renderDialog({ initialVersion: "v1.15.0", initialRepoURL: "https://mirror.example.com" });
    expect(screen.getByLabelText("Repository")).toHaveValue("https://mirror.example.com");
    expect(state.versionsFor).toBe("https://mirror.example.com");
    expect(version()).toHaveValue("v1.15.0");
  });

  it("dry runs and shows which objects and values change", async () => {
    put.mockResolvedValue({ data: {
      release: { revision: "4", chart: "cert-manager-v1.16.0", app_version: "v1.16.0" },
      manifest: "---\n# Source: cert-manager/templates/deployment.yaml\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: certs\n  namespace: cert-manager\nspec:\n  replicas: 2\n",
      config: { installCRDs: true, replicaCount: 2 },
    } });
    renderDialog();
    fireEvent.change(screen.getByLabelText("The release's values"), { target: { value: "installCRDs: true\nreplicaCount: 2\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Dry run" }));
    expect(await screen.findByRole("status")).toHaveTextContent("revision 4 with cert-manager-v1.16.0");
    expect(put).toHaveBeenCalledWith("/api/v1/helm/releases/cert-manager/certs", expect.anything(), expect.objectContaining({ retries: 0 }));
    expect(body()).toMatchObject({ chartName: "cert-manager", version: "v1.16.0", dryRun: true, resetValues: true, values: "installCRDs: true\nreplicaCount: 2\n" });
    expect(screen.getByText("Objects: 1 changed, 0 added, 0 removed, 0 unchanged")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Values that change" })).toHaveTextContent("replicaCount1 → 2");

    // A change makes that answer stale.
    fireEvent.change(version(), { target: { value: "v1.15.0" } });
    expect(screen.getByText(/You changed something since this dry run/)).toBeInTheDocument();
  });

  // Helm upgrades a release it applies server-side without taking over
  // fields other managers own, and the upgrade fails on them; the dry run
  // names them, and taking them over checks again and goes with the upgrade.
  it("names the fields other tools own, and takes them over on request", async () => {
    const conflict = { checked: 1, problems: [{ kind: "Deployment", name: "certs", namespace: "cert-manager", message: "Apply failed with 1 conflict: conflict with \"kubectl-scale\" using apps/v1: .spec.replicas", conflicts: [{ field: ".spec.replicas", manager: "kubectl-scale" }] }] };
    put.mockImplementation((_path: string, sent: { forceConflicts?: boolean; dryRun?: boolean; operationId?: string }) => Promise.resolve({ data: sent.dryRun
      ? { release: { revision: "4" }, check: sent.forceConflicts ? { checked: 1, problems: [] } : conflict }
      : { id: sent.operationId, done: true, result: { release: { revision: "4" } } } }));
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Dry run" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(".spec.replicas");
    expect(alert).toHaveTextContent("kubectl-scale");
    expect(body()).not.toHaveProperty("forceConflicts");
    fireEvent.click(within(alert).getByRole("button", { name: "Check again, taking over these fields" }));
    expect(await screen.findByText(/The API server accepts every object/)).toBeInTheDocument();
    expect(body()).toMatchObject({ dryRun: true, forceConflicts: true });
    expect(screen.queryByText(/You changed something since this dry run/)).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Take over fields other tools own/ })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Upgrade" }));
    await waitFor(() => expect(body()).toMatchObject({ forceConflicts: true, operationId: expect.any(String) }));
  });

  // The button goes with the conflicts it offers to take over; the keyboard
  // stays in the dry run's result, while it checks again and after.
  it("keeps focus on the dry run's result when the fields are taken over", async () => {
    const conflict = { checked: 1, problems: [{ kind: "Deployment", name: "certs", namespace: "cert-manager", message: "Apply failed", conflicts: [{ field: ".spec.replicas", manager: "kubectl-scale" }] }] };
    let answer: (v: unknown) => void = () => {};
    put.mockImplementation((_path: string, sent: { forceConflicts?: boolean }) => (sent.forceConflicts
      ? new Promise((r) => { answer = r; })
      : Promise.resolve({ data: { release: { revision: "4" }, check: conflict } })));
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Dry run" }));
    const button = within(await screen.findByRole("alert")).getByRole("button", { name: "Check again, taking over these fields" });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(body()).toMatchObject({ forceConflicts: true }));
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toHaveTextContent(".spec.replicas, which kubectl-scale owns");
    answer({ data: { release: { revision: "4" }, check: { checked: 1, problems: [] } } });
    await screen.findByText(/The API server accepts every object/);
    await waitFor(() => expect(document.activeElement).toHaveTextContent(/The API server accepts every object/));
  });

  // Dry run is disabled while it runs, which dropped the keyboard's focus to
  // the page: it stays in the dialog, on the verdict once there is one, or
  // on what went wrong.
  it("keeps focus in the dialog while the footer's dry run runs, then on its verdict", async () => {
    let answer: (v: unknown) => void = () => {};
    put.mockImplementation(() => new Promise((r) => { answer = r; }));
    renderDialog();
    const button = screen.getByRole("button", { name: "Dry run" });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    // A browser takes focus off a disabled button (jsdom doesn't), to the page.
    expect(document.activeElement).not.toBe(button);
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    answer({ data: { release: { revision: "4" }, check: { checked: 1, problems: [] } } });
    await screen.findByText(/The API server accepts every object/);
    await waitFor(() => expect(document.activeElement).toHaveTextContent(/The API server accepts every object/));
  });

  it("puts focus on what went wrong when the footer's dry run fails", async () => {
    put.mockRejectedValue(new ApiError(422, "Unprocessable", { error: "invalid", message: "values don't fit the schema" }));
    renderDialog();
    const button = screen.getByRole("button", { name: "Dry run" });
    button.focus();
    fireEvent.click(button);
    await screen.findByText(/values don't fit the schema/);
    await waitFor(() => expect(document.activeElement).toHaveTextContent(/values don't fit the schema/));
  });

  it("from the new version's defaults, sends only what differs from them", async () => {
    put.mockResolvedValue({ data: { release: {} } });
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Defaults of v1.16.0" }));
    const editor = screen.getByLabelText("Values for v1.16.0");
    fireEvent.change(editor, { target: { value: "# Install the CRDs\ninstallCRDs: true\nreplicaCount: 1\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Dry run" }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(body()).toMatchObject({ resetValues: true, values: "installCRDs: true\n" });
  });

  it("from defaults, keeps only the edits after a version change", async () => {
    put.mockResolvedValue({ data: { release: {} } });
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Defaults of v1.16.0" }));
    fireEvent.change(screen.getByLabelText("Values for v1.16.0"), { target: { value: "# Install the CRDs\ninstallCRDs: true\nreplicaCount: 1\n" } });
    fireEvent.change(version(), { target: { value: "v1.15.0" } });
    expect(screen.getByText("Your edits were kept. Values you didn't change now use the defaults of v1.15.0.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dry run" }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    // v1.15.0's replicaCount of 2 applies; v1.16.0's 1 isn't sent as an edit.
    expect(body()).toMatchObject({ version: "v1.15.0", resetValues: true, values: "installCRDs: true\n" });
  });

  it("upgrades, remembers the repository for this release, and closes", async () => {
    // 202 with the operation, here already done.
    put.mockImplementation((_path: string, sent: { operationId?: string }) => Promise.resolve({ data: { id: sent.operationId, done: true, result: { release: { revision: "4" } } } }));
    const onClose = renderDialog();
    fireEvent.change(screen.getByLabelText("Repository"), { target: { value: "oci://ghcr.io/me/charts" } });
    fireEvent.click(screen.getByRole("button", { name: "Upgrade" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(body()).toMatchObject({ repoURL: "oci://ghcr.io/me/charts", wait: true, timeout: 300 });
    expect(body().operationId).toEqual(expect.any(String));
    expect(put.mock.calls.at(-1)?.[2]).toMatchObject({ headers: { Prefer: "respond-async" }, retries: 0 });
    expect(toast.success).toHaveBeenCalledWith("Upgraded certs to revision 4");
    expect(localStorage.getItem("kg-helm-repo:cert-manager/certs")).toBe("oci://ghcr.io/me/charts");
    expect(localStorage.getItem("kg-helm-chart-repo:cert-manager")).toBe("oci://ghcr.io/me/charts");
  });

  it("stays open and says why when the server refuses", async () => {
    put.mockRejectedValue(new ApiError(500, "Internal Server Error", { error: "helm_error", message: "failed to upgrade Helm release: field is immutable" }));
    const onClose = renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Upgrade" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Upgrade failed");
    expect(screen.getByRole("alert")).toHaveTextContent("failed to upgrade Helm release: field is immutable");
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Upgrade" })).toBeEnabled();
  });

  it("opened again while the release's upgrade or rollback runs, shows that instead of starting another", () => {
    useHelmOperations.setState({ ops: { "op-1": {
      id: "op-1", action: "rollback", namespace: "cert-manager", name: "certs", cluster: useAppStore.getState().currentContext,
      startedAt: Date.now(), status: "running", events: [{ time: "t", step: "update", count: 3 }], wait: false, timeout: 300, detached: true,
    } } });
    const onClose = renderDialog();
    expect(screen.getByRole("status")).toHaveTextContent("Rolling back certs in cert-manager");
    expect(screen.getByText("Applying changes to 3 objects")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Upgrade" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close and keep running" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("says the cluster is production before the release changes there", () => {
    useAppStore.setState({ currentContext: "shop-prod", clusterMarks: { "shop-prod": { production: true } } } as never);
    renderDialog();
    expect(screen.getByText("shop-prod is a production cluster.")).toBeInTheDocument();
    useAppStore.setState({ currentContext: "", clusterMarks: {} } as never);
  });

  it("refuses values that aren't YAML", () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText("The release's values"), { target: { value: "a: [1, 2\n" } });
    expect(screen.getByRole("alert")).toHaveTextContent(/Line \d/);
    expect(screen.getByRole("button", { name: "Upgrade" })).toBeDisabled();
  });
});
