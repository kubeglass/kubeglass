// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";

// A textarea stands in for Monaco.
vi.mock("@/components/editor/lazyMonaco", () => ({
  MonacoEditor: ({ value, onChange, options }: { value: string; onChange?: (v: string) => void; options?: { ariaLabel?: string; readOnly?: boolean } }) => (
    <textarea aria-label={options?.ariaLabel ?? "editor"} value={value} readOnly={options?.readOnly} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

const { post, get, toast } = vi.hoisted(() => ({
  post: vi.fn(),
  get: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), loading: vi.fn(), dismiss: vi.fn(), action: vi.fn() },
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { post, get } }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));
vi.mock("@/hooks/kube-query", () => ({
  useHelmReleases: () => ({ data: [{ name: "taken", namespace: "shop", revision: 1, updated: "", status: "deployed", chart: "podinfo-6.7.0", appVersion: "" }] }),
}));
vi.mock("@/hooks/kube-query/resource-hooks", () => ({ useNamespaces: () => ({ data: ["default", "shop"] }) }));
const defaults = "# Number of pods\nreplicaCount: 1\nui:\n  message: hello\n";
// An older version with other defaults.
const oldDefaults = "# Number of pods\nreplicaCount: 2\nui:\n  message: hi\n";
vi.mock("@/hooks/operations/useHelmCharts", () => ({
  useChartVersions: () => ({ data: [
    { version: "7.0.0-rc.1", appVersion: "7.0.0", prerelease: true },
    { version: "6.15.0", appVersion: "6.15.0" },
    { version: "6.7.0", appVersion: "6.7.0" },
  ], isLoading: false }),
  useChartValues: (_repo: string, _chart: string, version: string) => ({ data: { version, values: version === "6.7.0" ? oldDefaults : defaults }, isLoading: false }),
  useChartReadme: () => ({ data: { version: "6.15.0", name: "README.md", readme: "# Podinfo\nA tiny web app." }, isLoading: false }),
}));

import { HelmInstallDialog } from "../HelmInstallDialog";
import { useHelmOperations } from "../operations";

/** The server's answer to an install: 202 with its operation, done at once. */
const installed = (_path: string, sent: { operationId?: string }) => Promise.resolve({ data: { id: sent.operationId, done: true, result: { status: "installed" } } });

function renderDialog() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <HelmInstallDialog chart={{ name: "podinfo/podinfo", version: "7.0.0-rc.1" }} repoName="podinfo" repoURL="https://stefanprodan.github.io/podinfo" onClose={onClose} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return onClose;
}

const body = () => post.mock.calls.at(-1)?.[1] as Record<string, unknown>;
const editor = () => screen.getByLabelText<HTMLTextAreaElement>("Values for 6.15.0");

describe("HelmInstallDialog", () => {
  beforeEach(() => {
    post.mockReset();
    get.mockReset();
    // An operation the dialog follows is done when asked about.
    get.mockImplementation((path: string) => Promise.resolve(path.startsWith("/api/v1/helm/operations/") ? { data: { done: true } } : undefined));
    for (const f of Object.values(toast)) f.mockReset();
    useHelmOperations.setState({ ops: {} });
    useAppStore.setState({ currentNamespace: "shop", currentContext: "colima" } as never);
  });

  it("starts at the newest stable version with its defaults, pre-releases behind a checkbox", async () => {
    renderDialog();
    expect(await axe(document.body)).toHaveNoViolations();
    const version = screen.getByRole("combobox", { name: "Version" });
    expect(version).toHaveValue("6.15.0");
    expect(within(version).queryByRole("option", { name: /7\.0\.0-rc\.1/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Show pre-releases"));
    expect(within(version).getByRole("option", { name: "7.0.0-rc.1 · pre-release" })).toBeInTheDocument();
    expect(editor()).toHaveValue(defaults);
    expect(screen.getByLabelText("Namespace")).toHaveValue("shop");
  });

  it("says the cluster is production before anything is installed there", () => {
    useAppStore.setState({ currentContext: "shop-prod", clusterMarks: { "shop-prod": { production: true } } } as never);
    renderDialog();
    expect(screen.getByText("shop-prod is a production cluster.")).toBeInTheDocument();
    useAppStore.setState({ currentContext: "", clusterMarks: {} } as never);
  });

  it("checks the release name before sending anything", () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText("Release name"), { target: { value: "Bad_Name" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Use lowercase letters");
    fireEvent.change(screen.getByLabelText("Release name"), { target: { value: "taken" } });
    expect(screen.getByRole("alert")).toHaveTextContent("taken already exists in shop");
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(post).not.toHaveBeenCalled();
  });

  it("dry runs and lists what the install would make", async () => {
    post.mockResolvedValue({ data: {
      release: { chart: "podinfo-6.15.0" },
      manifest: "---\n# Source: podinfo/templates/deployment.yaml\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: podinfo\n  namespace: lab\n",
      hooks: [{ path: "podinfo/templates/tests/jwt.yaml", events: ["test"], manifest: "apiVersion: v1\nkind: Pod\nmetadata:\n  name: podinfo-jwt-test\n" }],
      notes: "Visit http://localhost:9898",
      config: {},
    } });
    renderDialog();
    fireEvent.change(screen.getByLabelText("Namespace"), { target: { value: "lab" } });
    expect(screen.getByText("lab doesn't exist yet.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dry run" }));
    // The Objects tab counts the hook too: the sentence says it is one.
    expect(await screen.findByText(/would make 1 object, plus 1 hook object \(test\)\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "2 objects" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("The API server accepts every object.");
    expect(body()).toMatchObject({ dryRun: true, namespace: "lab", createNamespace: true, chartName: "podinfo", version: "6.15.0", values: "" });
    const objects = screen.getByRole("list", { name: "Objects the release would make" });
    expect(objects).toHaveTextContent("Deployment");
    expect(objects).toHaveTextContent("hook: test");
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    expect(screen.getByText("Visit http://localhost:9898")).toBeInTheDocument();
  });

  // Dry run is disabled while it runs, which dropped the keyboard's focus to
  // the page: it stays in the dialog, then goes to the verdict.
  it("keeps focus in the dialog while the dry run runs, then on its verdict", async () => {
    let answer: (v: unknown) => void = () => {};
    post.mockImplementation(() => new Promise((r) => { answer = r; }));
    renderDialog();
    const button = screen.getByRole("button", { name: "Dry run" });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    // A browser takes focus off a disabled button (jsdom doesn't), to the page.
    expect(document.activeElement).not.toBe(button);
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    answer({ data: { release: { chart: "podinfo-6.15.0" }, manifest: "---\napiVersion: v1\nkind: Service\nmetadata:\n  name: podinfo\n", config: {} } });
    await screen.findByText(/The API server accepts every object/);
    await waitFor(() => expect(document.activeElement).toHaveTextContent(/The API server accepts every object/));
  });

  it("says which objects the API server refuses", async () => {
    post.mockResolvedValue({ data: {
      release: { chart: "podinfo-6.15.0" },
      manifest: "---\napiVersion: v1\nkind: Service\nmetadata:\n  name: podinfo\n",
      check: { checked: 1, problems: [{ kind: "Service", name: "podinfo", namespace: "shop", message: 'Service "podinfo" is invalid: spec.type: Unsupported value: "Bogus"' }] },
    } });
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Dry run" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The cluster refused 1 object, so the install would fail:");
    expect(alert).toHaveTextContent('Service podinfo: Service "podinfo" is invalid: spec.type: Unsupported value: "Bogus"');
  });

  it("installs with only the values that differ from the defaults", async () => {
    post.mockImplementation(installed);
    const onClose = renderDialog();
    fireEvent.change(editor(), { target: { value: defaults.replace("replicaCount: 1", "replicaCount: 2") } });
    expect(screen.getByText(/1 value changed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(body()).toMatchObject({ releaseName: "podinfo", namespace: "shop", values: "replicaCount: 2\n", createNamespace: false, wait: true, timeout: 300 });
    expect(body().operationId).toEqual(expect.any(String));
    // Asked to, the server answers at once, so no request waits as long as Helm does.
    expect(post.mock.calls.at(-1)?.[2]).toMatchObject({ headers: { Prefer: "respond-async" }, retries: 0, timeoutMs: 60_000 });
    expect(toast.action).toHaveBeenCalledWith("Installed podinfo in shop", "Open", expect.any(Function));
  });

  it("keeps only the edits after a version change, and the values not edited take the new defaults", async () => {
    post.mockResolvedValue({ data: {} });
    renderDialog();
    fireEvent.change(editor(), { target: { value: defaults.replace("message: hello", "message: from me") } });
    fireEvent.change(screen.getByRole("combobox", { name: "Version" }), { target: { value: "6.7.0" } });
    expect(screen.getByText("Your edits were kept. Values you didn't change now use the defaults of 6.7.0.")).toBeInTheDocument();
    expect(screen.getByText(/1 value changed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dry run" }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    // Not replicaCount: 1 from 6.15.0's defaults: 6.7.0's 2 applies.
    expect(body()).toMatchObject({ version: "6.7.0", values: "ui:\n  message: from me\n" });
  });

  it("installs with Ctrl+Enter from inside the values editor, which keeps other keys to itself", async () => {
    post.mockImplementation(installed);
    renderDialog();
    // Monaco handles the keys typed in it and stops them there.
    editor().addEventListener("keydown", (e) => e.stopPropagation());
    fireEvent.keyDown(editor(), { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(post).toHaveBeenCalled());
    // The install, not a dry run.
    expect(body()).toMatchObject({ releaseName: "podinfo", operationId: expect.any(String) });
    expect(body().dryRun).toBeUndefined();
  });

  it("stays open with Helm's message when the install fails", async () => {
    post.mockRejectedValue(new ApiError(500, "Internal Server Error", { error: "helm_error", message: "failed to install Helm release: Service \"podinfo\" is invalid" }));
    const onClose = renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(await screen.findByText(/Service "podinfo" is invalid/)).toBeInTheDocument();
    expect(screen.getByText("Install failed")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  // The install's request answered; then KubeGlass restarted, and forgot it.
  it("says the outcome is unknown, not failed, when KubeGlass lost track of the install", async () => {
    post.mockImplementation((_path: string, sent: { operationId?: string }) => Promise.resolve({ data: { id: sent.operationId, done: false } }));
    get.mockRejectedValue(new ApiError(404, "Not Found", { error: "not_found", message: "no such Helm operation" }));
    const onClose = renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(await screen.findByText("Lost track of installing podinfo in shop", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByText(/Check the release's status and history/)).toBeInTheDocument();
    expect(screen.queryByText("Install failed")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("opened again while its install runs, shows it, and closes when it's done", async () => {
    useHelmOperations.setState({ ops: { "op-1": {
      id: "op-1", action: "install", namespace: "shop", name: "web", chart: "podinfo", cluster: "colima",
      startedAt: Date.now(), status: "running", events: [], wait: true, timeout: 300, detached: true,
    } } });
    const onClose = renderDialog();
    expect(screen.getByRole("status")).toHaveTextContent("Installing web in shop");
    expect(screen.getByRole("button", { name: "Close and keep running" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Install" })).not.toBeInTheDocument();
    // Shown here, the operation has no notification of its own.
    expect(useHelmOperations.getState().ops["op-1"]?.detached).toBe(false);
    act(() => useHelmOperations.setState((s) => ({ ops: { "op-1": { ...s.ops["op-1"]!, status: "done" } } })));
    expect(onClose).toHaveBeenCalled();
    expect(toast.action).toHaveBeenCalledWith("Installed web in shop", "Open", expect.any(Function));
  });

  it("sends values pasted without the defaults as they are, the defaults kept", async () => {
    post.mockResolvedValue({ data: { status: "installed" } });
    renderDialog();
    fireEvent.change(editor(), { target: { value: "ui:\n  message: from my file\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Changes" }));
    expect(screen.getByRole("list", { name: "Values changed from the chart's defaults" })).toHaveTextContent('ui.message"hello" → "from my file"');
    expect(screen.queryByText("Removed")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dry run" }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(body().values).toBe("ui:\n  message: from my file\n");
  });

  it("asks before throwing edited values away", () => {
    const onClose = renderDialog();
    fireEvent.change(editor(), { target: { value: "replicaCount: 3\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("alertdialog", { name: "Discard your changes to the values?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("shows the README as text", () => {
    renderDialog();
    fireEvent.click(screen.getByRole("tab", { name: "README" }));
    expect(screen.getByRole("heading", { name: "Podinfo" })).toBeInTheDocument();
  });
});
