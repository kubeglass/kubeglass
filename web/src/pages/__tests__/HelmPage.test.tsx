// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";
import type { HelmRelease } from "@/types/helm";

const { api, confirmed } = vi.hoisted(() => ({
  api: { delete: vi.fn(), post: vi.fn(), get: vi.fn() },
  confirmed: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/components/dialogs/ConfirmDialog", async (orig) => ({ ...(await orig<object>()), confirm: confirmed }));

const { state, setReleases, subscribe, valuesCalls, checkUpdates } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    releases: [] as HelmRelease[], readOnly: false, admin: true, notes: "", latest: [] as unknown[], olderLoading: false, historyPlaceholder: false, error: null as unknown,
    manifest: "", valuesManifest: "", readSecrets: false as boolean | undefined, secretChecks: [] as unknown[],
  };
  return {
    state,
    // A list refetch, as the query would deliver it.
    setReleases: (r: HelmRelease[]) => { state.releases = r; listeners.forEach((l) => l()); },
    subscribe: (l: () => void) => { listeners.add(l); return () => listeners.delete(l); },
    valuesCalls: [] as unknown[],
    checkUpdates: vi.fn(),
  };
});

// The cluster's workload lists, which the release page doesn't need to read.
const workloadLists = vi.hoisted(() => ({
  deployments: vi.fn(() => ({ data: [] })), statefulSets: vi.fn(() => ({ data: [] })), daemonSets: vi.fn(() => ({ data: [] })), cronJobs: vi.fn(() => ({ data: [] })),
}));
vi.mock("@/hooks/kube-query", async () => {
  const { useState, useSyncExternalStore } = await import("react");
  return {
  useHelmReleases: () => {
    const releases = useSyncExternalStore(subscribe, () => state.releases);
    return { data: state.error ? undefined : releases, isLoading: false, isError: !!state.error, error: state.error, refetch: vi.fn(), dataUpdatedAt: 0 };
  },
  // Oldest first, as helm history lists them.
  useHelmReleaseHistory: () => ({ data: [{ revision: 1, status: "superseded", chart: "podinfo-6.7.0", appVersion: "6.7.0", updated: "", description: "Install complete" }, { revision: 2, status: "deployed", chart: "podinfo-6.7.0", appVersion: "6.7.0", updated: "", description: "Upgrade complete" }], isLoading: false, isPlaceholderData: state.historyPlaceholder }),
  useHelmReleaseValues: (_ns: string, _name: string, opts?: { all?: boolean; revision?: number }) => {
    valuesCalls.push(opts);
    // While revision 1 loads, the values kept on screen are the current revision's.
    if (opts?.revision === 1 && state.olderLoading) return { data: { ui: { message: "hi" } }, isLoading: false, isPlaceholderData: true, isFetching: true };
    return { data: opts?.all ? { replicaCount: 1, ui: { message: "hi", color: "#34577c" } } : opts?.revision === 1 ? { ui: { message: "old" } } : { ui: { message: "hi" } }, isLoading: false };
  },
  // With showValues, the manifest the server answers to someone who may read Secrets.
  // The workloads the release's application is made of (useApplications).
  useDeployments: workloadLists.deployments,
  useStatefulSets: workloadLists.statefulSets,
  useDaemonSets: workloadLists.daemonSets,
  useCronJobs: workloadLists.cronJobs,
  // For useUrlScope, which the app mounts beside every page.
  useContexts: () => ({ data: [{ name: "dev", cluster: "dev", isCurrent: true }], isPlaceholderData: false }),
  useHelmRelease: (_ns: string, _name: string, opts?: { enabled?: boolean; showValues?: boolean }) =>
    ({ data: opts?.enabled === false ? undefined : { notes: state.notes, manifest: opts?.showValues ? state.valuesManifest : state.manifest }, isLoading: false, isError: false }),
  // The real one is tested in hooks/kube-query: what the cache keeps.
  useHelmReleaseSecretValues: (_ns: string, _name: string, opts: { enabled: boolean }) => {
    const [shown, setShown] = useState(false);
    return { shown, toggle: () => setShown((s) => !s), data: shown && opts.enabled ? { notes: state.notes, manifest: state.valuesManifest } : undefined, isLoading: false, isError: false };
  },
  };
});
vi.mock("@/hooks/security/useCanI", () => ({
  useCanI: (check: { verb: string; resource: string; namespace?: string } | null) => {
    if (check?.resource !== "secrets") return true;
    state.secretChecks.push(check);
    return state.readSecrets;
  },
}));
vi.mock("@/hooks/security/usePermissions", () => ({ useReadOnly: () => state.readOnly, useWhoAmI: () => ({ data: { isAdmin: state.admin } }) }));
vi.mock("@/components/shared/DataFreshness", () => ({ DataFreshness: () => null }));
vi.mock("@/hooks/operations/useHelmCharts", () => ({
  useChartUpdates: () => ({ data: state.latest }),
  useUpdateHelmRepos: () => ({ mutate: checkUpdates, isPending: false }),
}));
vi.mock("@/components/helm/HelmUpgradeDialog", () => ({
  HelmUpgradeDialog: ({ release, initialVersion, initialRepoURL }: { release: HelmRelease; initialVersion?: string; initialRepoURL?: string }) => (
    <div role="dialog">upgrade {release.chart}{initialVersion ? ` to ${initialVersion} from ${initialRepoURL}` : ""}</div>
  ),
}));
vi.mock("@/components/resources/ResourceDiffViewer", () => ({
  ResourceDiffViewer: ({ leftYaml, rightYaml }: { leftYaml: string; rightYaml: string }) => <pre data-testid="diff">{`${leftYaml}|${rightYaml}`}</pre>,
}));

import { useHelmOperations } from "@/components/helm/operations";
import { kubeToast } from "@/components/notifications/Toast";
import { useUrlScope } from "@/hooks/ui/useUrlScope";

import { HelmPage } from "../extend/HelmPage";

/** The page as the app shows it, with the address kept in step with the namespace (App.tsx). */
function ScopedHelmPage() {
  useUrlScope();
  return <HelmPage />;
}

const podinfo: HelmRelease = {
  name: "web", namespace: "apps", revision: 2, updated: "", status: "deployed", chart: "podinfo-6.7.0", appVersion: "6.7.0",
};

function renderPage(path = "/apps?tab=helm") {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}><HelmPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

function openRelease() {
  fireEvent.click(screen.getByText("web", { selector: "span" }));
}

describe("HelmPage", () => {
  beforeEach(() => {
    state.releases = [podinfo];
    state.readOnly = false;
    state.notes = "";
    state.latest = [];
    valuesCalls.length = 0;
    checkUpdates.mockReset();
    state.error = null;
    state.admin = true;
    state.historyPlaceholder = false;
    state.manifest = "";
    state.valuesManifest = "";
    state.readSecrets = false;
    state.secretChecks.length = 0;
    for (const list of Object.values(workloadLists)) list.mockClear();
    useHelmOperations.setState({ ops: {} });
    for (const f of Object.values(api)) f.mockReset();
    confirmed.mockReset();
  });

  /** The operation a request names in operation=, or its body's operationId, done at once. */
  const doneAt = (path: string, body?: { operationId?: string }) =>
    ({ data: { id: body?.operationId ?? new URL(path, "http://kubeglass").searchParams.get("operation"), done: true, result: {} } });

  it("rolls back in the background, asking for the operation at once", async () => {
    api.post.mockImplementation((path: string, body: { operationId?: string }) => Promise.resolve(doneAt(path, body)));
    renderPage("/apps?tab=helm&release=apps%2Fweb");
    fireEvent.click(screen.getByRole("button", { name: /^Revision #1\b/ }));
    fireEvent.click(screen.getByRole("button", { name: "Roll back to revision 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm roll back to revision 1" }));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0]?.[0]).toBe("/api/v1/helm/releases/apps/web/rollback");
    expect(api.post.mock.calls[0]?.[2]).toMatchObject({ headers: { Prefer: "respond-async" }, retries: 0 });
  });

  // Each uninstall holds one of the user's Helm operations on the server.
  it("uninstalls the releases picked a few at a time", async () => {
    state.releases = Array.from({ length: 6 }, (_, i) => ({ ...podinfo, name: `web-${i}` }));
    const answers: (() => void)[] = [];
    api.delete.mockImplementation((path: string) => new Promise((resolve) => answers.push(() => resolve(doneAt(path)))));
    confirmed.mockResolvedValue(true);
    renderPage();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
    fireEvent.click(within(screen.getByRole("toolbar", { name: "Selection" })).getByRole("button", { name: "Uninstall" }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledTimes(4));
    expect(api.delete.mock.calls[0]?.[1]).toMatchObject({ headers: { Prefer: "respond-async" }, retries: 0 });
    await act(async () => answers.shift()?.());
    await waitFor(() => expect(api.delete).toHaveBeenCalledTimes(5));
    await act(async () => { while (answers.length) answers.shift()?.(); await Promise.resolve(); });
    await waitFor(() => expect(api.delete).toHaveBeenCalledTimes(6));
  });

  // The release page went and the focus with it, onto the page's body.
  // Read as the focused element's: a role query over the whole table at each try is too slow here.
  const listHasFocus = () => expect(document.activeElement).toMatchObject({ tagName: "DIV", role: "region", ariaLabel: "Helm releases" });

  it("gives the focus to the list after an uninstall from the release's page", async () => {
    api.delete.mockImplementation((path: string) => Promise.resolve(doneAt(path)));
    confirmed.mockResolvedValue(true);
    renderPage("/apps?tab=helm&release=apps%2Fweb");
    fireEvent.click(screen.getByText("Uninstall", { selector: "button" }));
    await waitFor(listHasFocus);
  });

  it("gives the focus to the list after Back from the release's page", async () => {
    renderPage("/apps?tab=helm&release=apps%2Fweb");
    fireEvent.click(screen.getByText("Helm releases", { selector: "button" }));
    await waitFor(listHasFocus);
  });

  it("says Helm keeps releases in Secrets when the user may not read them in the namespace", async () => {
    const { ApiError } = await import("@/lib/api");
    state.error = new ApiError(403, "Forbidden", { error: "forbidden", message: "your Kubernetes permissions do not allow listing Helm releases in kg-games" });
    useAppStore.setState({ currentNamespace: "kg-games" });
    renderPage();
    expect(screen.getByText("You can't see Helm releases here")).toBeInTheDocument();
    expect(screen.getByText(/Helm keeps releases in Secrets, which your Kubernetes user may not read in kg-games/)).toBeInTheDocument();
    expect(screen.queryByText(/pick one in the namespace picker/)).toBeNull();
    useAppStore.setState({ currentNamespace: "all" });
  });

  it("offers a newer chart version from the repository and upgrades to it in one click", () => {
    state.latest = [{ chart: "podinfo", version: "6.7.0", repo: "podinfo", repoURL: "https://stefanprodan.github.io/podinfo", latest: "6.15.0", hasVersion: true, indexUpdated: new Date(Date.now() - 2 * 86_400_000).toISOString() }];
    renderPage();
    expect(screen.getByRole("grid")).toHaveTextContent("6.7.0 → 6.15.0");
    expect(screen.getByText(/Repositories checked 2d ago/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Upgrade web to 6.15.0" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("upgrade podinfo-6.7.0 to 6.15.0 from https://stefanprodan.github.io/podinfo");

    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(checkUpdates).toHaveBeenCalled();
  });

  // useUpdateHelmRepos says which repositories weren't updated, also after the page has gone; the page said it again.
  it("leaves the repositories that weren't updated to the hook, and says when all were", () => {
    state.latest = [{ chart: "podinfo", version: "6.7.0", repo: "podinfo", repoURL: "https://stefanprodan.github.io/podinfo", latest: "6.15.0", hasVersion: true, indexUpdated: new Date().toISOString() }];
    const error = vi.spyOn(kubeToast, "error").mockImplementation(() => {});
    const success = vi.spyOn(kubeToast, "success").mockImplementation(() => {});
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    const { onSuccess } = checkUpdates.mock.calls[0]![1] as { onSuccess: (res: { name: string; error?: string; updated?: string }[]) => void };
    act(() => onSuccess([{ name: "podinfo", error: '"podinfo" can\'t be reached or has no valid index: 503' }]));
    expect(error).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
    act(() => onSuccess([{ name: "podinfo", updated: "2026-10-17T10:00:00Z" }]));
    expect(success).toHaveBeenCalledWith("Checked 1 repository");
    error.mockRestore();
    success.mockRestore();
  });

  it("shows user-supplied or computed values, and what changed since another revision", async () => {
    renderPage("/apps?tab=helm&release=apps%2Fweb&view=values");
    expect(screen.getByText(/message: hi/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Computed" }));
    expect(valuesCalls.at(-1)).toMatchObject({ all: true });
    expect(screen.getByText(/color: '#34577c'/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "User-supplied" }));
    fireEvent.change(screen.getByLabelText("Compare with"), { target: { value: "1" } });
    expect(screen.getByRole("list", { name: "Values changed from revision 1 to 2" })).toHaveTextContent('ui.message"old" → "hi"');
    expect(await screen.findByTestId("diff")).toHaveTextContent("message: old");
  });

  it("doesn't say two revisions have the same values while one of them loads", () => {
    state.olderLoading = true;
    renderPage("/apps?tab=helm&release=apps%2Fweb&view=values");
    fireEvent.change(screen.getByLabelText("Compare with"), { target: { value: "1" } });
    expect(screen.queryByText("Revisions 1 and 2 have the same values.")).toBeNull();
    expect(screen.getAllByText("Loading").length).toBeGreaterThan(0);
    state.olderLoading = false;
  });

  it("says the cluster is production before a rollback", () => {
    useAppStore.setState({ currentContext: "shop-prod", clusterMarks: { "shop-prod": { production: true } } } as never);
    renderPage("/apps?tab=helm&release=apps%2Fweb");
    fireEvent.click(screen.getByRole("button", { name: /^Revision #1\b/ }));
    fireEvent.click(screen.getByRole("button", { name: "Roll back to revision 1" }));
    expect(within(screen.getByRole("region", { name: "Rollback comparison" })).getByText("shop-prod is a production cluster.")).toBeInTheDocument();
    useAppStore.setState({ currentContext: "", clusterMarks: {} } as never);
  });

  // Another release's revisions under this one's name would roll it back to theirs.
  it("offers no rollback to revisions kept on screen while the release's own load", () => {
    state.historyPlaceholder = true;
    renderPage("/apps?tab=helm&release=apps%2Fweb");
    fireEvent.click(screen.getByRole("button", { name: /^Revision #1\b/ }));
    expect(screen.queryByRole("button", { name: "Roll back to revision 1" })).toBeNull();
  });

  it("offers no rollback while an operation runs on the release", () => {
    useHelmOperations.setState({ ops: { "op-1": {
      id: "op-1", action: "upgrade", namespace: "apps", name: "web", cluster: useAppStore.getState().currentContext,
      startedAt: Date.now(), status: "running", events: [], wait: true, timeout: 300, detached: true,
    } } });
    renderPage("/apps?tab=helm&release=apps%2Fweb");
    fireEvent.click(screen.getByRole("button", { name: /^Revision #1\b/ }));
    expect(screen.queryByRole("button", { name: "Roll back to revision 1" })).toBeNull();
    expect(screen.getByRole("list", { name: "Helm operations" })).toHaveTextContent("Upgrading web in apps");
  });

  // The repositories are the server's, for every user.
  it("leaves checking the repositories for updates to admins", () => {
    state.latest = [{ chart: "podinfo", version: "6.7.0", repo: "podinfo", repoURL: "https://stefanprodan.github.io/podinfo", latest: "6.15.0", hasVersion: true }];
    state.admin = false;
    renderPage();
    expect(screen.getByRole("grid")).toHaveTextContent("6.7.0 → 6.15.0");
    expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull();
  });

  it("names each history row by what it shows", () => {
    renderPage("/apps?tab=helm&release=apps%2Fweb");
    // The accessible name holds the visible text "#1 superseded" (WCAG 2.5.3, label in name).
    expect(screen.getByRole("button", { name: /^Revision #1 superseded/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Revision #2 current deployed/ })).toBeInTheDocument();
  });

  it("upgrades from the release, and shows the new revision once the list has it", () => {
    renderPage();
    openRelease();
    fireEvent.click(screen.getByRole("button", { name: "Upgrade" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("upgrade podinfo-6.7.0");

    act(() => setReleases([{ ...podinfo, revision: 3, chart: "podinfo-6.8.0" }]));
    expect(screen.getByRole("region", { name: "Release overview" })).toHaveTextContent("podinfo-6.8.0");
  });

  it("drops the app version and revision on a narrow list, and keeps the update column longest", () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(950);
    try {
      const { unmount } = renderPage();
      const header = (name: string) => screen.queryByRole("columnheader", { name: new RegExp(`^${name}`) });
      expect(header("Update available")).toBeInTheDocument();
      expect(header("Chart")).toBeInTheDocument();
      expect(header("App version")).not.toBeInTheDocument();
      expect(header("Revision")).not.toBeInTheDocument();
      unmount();

      width.mockReturnValue(600);
      renderPage();
      expect(header("Update available")).toBeInTheDocument();
      expect(header("Status")).toBeInTheDocument();
      expect(header("Namespace")).not.toBeInTheDocument();
      expect(header("Age")).not.toBeInTheDocument();
    } finally {
      width.mockRestore();
    }
  });

  it("lists the newest revision first", () => {
    renderPage("/apps?tab=helm&release=apps%2Fweb");
    const revisions = within(screen.getByRole("list", { name: "Revision timeline" })).getAllByRole("listitem");
    expect(revisions.map((li) => li.textContent?.match(/#\d+/)?.[0])).toEqual(["#2", "#1"]);
  });

  it("shows the chart's notes", () => {
    state.notes = "Visit http://localhost:9898";
    renderPage();
    openRelease();
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    expect(screen.getByRole("button", { name: "Notes" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Visit http://localhost:9898")).toBeInTheDocument();
  });

  it("opens the release a link names, on the view it names, and goes back to the list", () => {
    state.notes = "Visit http://localhost:9898";
    renderPage("/apps?tab=helm&release=apps%2Fweb&view=notes");
    expect(screen.getByRole("heading", { name: /web/ })).toBeInTheDocument();
    expect(screen.getByText("Visit http://localhost:9898")).toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Helm releases" }));
    expect(screen.getByRole("grid")).toHaveTextContent("podinfo-6.7.0");
  });

  // Opening a release looks like opening a page, so Back closes it, and
  // doesn't leave Applications for the page before.
  it("closes an open release on Back, and its Helm releases button goes back too", () => {
    function Back() {
      const navigate = useNavigate();
      const { pathname, search } = useLocation();
      return <button type="button" data-at={pathname + search} onClick={() => void navigate(-1)}>Browser back</button>;
    }
    const at = { get path() { return screen.getByRole("button", { name: "Browser back" }).dataset.at; } };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/resources/pods", "/apps?tab=helm"]} initialIndex={1}><HelmPage /><Back /></MemoryRouter>
      </QueryClientProvider>,
    );
    openRelease();
    expect(at.path).toBe("/apps?tab=helm&release=apps%2Fweb");
    fireEvent.click(screen.getByRole("button", { name: "Browser back" }));
    expect(at.path).toBe("/apps?tab=helm");
    expect(screen.getByRole("grid")).toHaveTextContent("podinfo-6.7.0");

    openRelease();
    fireEvent.click(screen.getByRole("button", { name: "Helm releases" }));
    expect(at.path).toBe("/apps?tab=helm");
    fireEvent.click(screen.getByRole("button", { name: "Browser back" }));
    expect(at.path).toBe("/resources/pods");
  });

  // axe: role=region on the <dl> took its dt and dd out of the list, and the
  // notes and manifest scrolled in a box the keyboard couldn't reach.
  it("keeps the release's facts a list, and lets the keyboard scroll its notes", () => {
    state.notes = "Visit http://localhost:9898";
    renderPage("/apps?tab=helm&release=apps%2Fweb&view=notes");
    const overview = screen.getByRole("region", { name: "Release overview" });
    expect(overview.tagName).not.toBe("DL");
    expect(overview.querySelector("dl > div > dt")).toBeTruthy();
    const notes = screen.getByRole("region", { name: "Notes" });
    expect(notes).toHaveAttribute("tabindex", "0");
    expect(notes).toHaveTextContent("Visit http://localhost:9898");
  });

  // "deployed" says Helm applied the manifest, not that anything runs: the
  // release's application page lists its objects, pods and their state.
  const deploymentInManifest = "---\n# Source: podinfo/templates/deployment.yaml\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web-podinfo\n";

  it("links the release to its application's page, read-only users too, from its manifest", () => {
    state.readOnly = true;
    state.manifest = deploymentInManifest;
    renderPage("/apps?tab=helm&release=apps%2Fweb");
    expect(screen.getByRole("link", { name: "Objects and pods" })).toHaveAttribute("href", "/apps/apps/web?source=helm");
    // Read off the manifest: none of the cluster's workload lists, which refresh every 30 s.
    for (const list of Object.values(workloadLists)) expect(list).not.toHaveBeenCalled();
  });

  // Flux's helm-controller labels what a release makes, so its application is Flux's: source=helm opened "No application".
  it("links a release Flux installed to its application as Flux's", () => {
    state.manifest = "---\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web-podinfo\n  labels:\n    helm.toolkit.fluxcd.io/name: web\n    helm.toolkit.fluxcd.io/namespace: flux-system\n";
    renderPage("/apps?tab=helm&release=apps%2Fweb");
    expect(screen.getByRole("link", { name: "Objects and pods" })).toHaveAttribute("href", "/apps/apps/web?source=flux");
  });

  // An application is made of workloads: a release of CRDs or ConfigMaps alone opened "No application".
  it("says a release with no workloads has no application to open", () => {
    state.manifest = "---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: web-settings\n";
    renderPage("/apps?tab=helm&release=apps%2Fweb");
    expect(screen.queryByRole("link", { name: "Objects and pods" })).toBeNull();
    expect(screen.getByText("No workloads: the release's objects are listed in Manifest.")).toBeInTheDocument();
  });

  // It came after the buttons and was first in their row, so Upgrade and Uninstall jumped right.
  it("keeps the link out of the row of buttons, which it would push along when it comes", () => {
    state.manifest = deploymentInManifest;
    renderPage("/apps?tab=helm&release=apps%2Fweb");
    const link = screen.getByRole("link", { name: "Objects and pods" });
    expect(screen.getByRole("button", { name: /Upgrade/ }).parentElement).not.toContainElement(link);
  });

  it("says when the release a link names isn't there", () => {
    renderPage("/apps?tab=helm&release=apps%2Fgone");
    expect(screen.getByRole("status")).toHaveTextContent("There is no release apps/gone in this cluster.");
  });

  const hashedSecret = "---\n# Source: web/templates/secret.yaml\napiVersion: v1\nkind: Secret\nmetadata:\n  name: web-auth\nstringData:\n  password: sha256:0c6e7b1f0a42\n";

  it("says the manifest's Secret values are hashes, and shows them to someone who may read Secrets", () => {
    state.manifest = hashedSecret;
    state.valuesManifest = hashedSecret.replace("sha256:0c6e7b1f0a42", "hunter2");
    state.readSecrets = true;
    renderPage("/apps?tab=helm&release=apps%2Fweb&view=manifest");
    expect(screen.getByText(/Secret values show as a short hash of each/)).toBeInTheDocument();
    expect(state.secretChecks).toContainEqual({ verb: "get", group: "", resource: "secrets", namespace: "apps" });
    expect(screen.getByRole("region", { name: "Manifest" })).toHaveTextContent("password: sha256:0c6e7b1f0a42");
    // One label, and whether it is pressed says whether the values show.
    const toggle = screen.getByRole("button", { name: "Show values" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(screen.getByRole("region", { name: "Manifest" })).toHaveTextContent("password: hunter2");
    expect(screen.getByText("Showing the Secret values you may read.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show values" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Show values" }));
    expect(screen.getByRole("region", { name: "Manifest" })).toHaveTextContent("password: sha256:0c6e7b1f0a42");
    expect(screen.getByRole("button", { name: "Show values" })).toHaveAttribute("aria-pressed", "false");
  });

  it("offers no Show values to someone who may not read Secrets, and no note without Secrets", () => {
    state.manifest = hashedSecret;
    renderPage("/apps?tab=helm&release=apps%2Fweb&view=manifest");
    expect(screen.getByText(/Secret values show as a short hash of each/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show values" })).toBeNull();
    cleanup();
    state.manifest = "---\n# Source: web/templates/svc.yaml\napiVersion: v1\nkind: Service\n";
    state.readSecrets = true;
    renderPage("/apps?tab=helm&release=apps%2Fweb&view=manifest");
    expect(screen.queryByText(/Secret values show as a short hash/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Show values" })).toBeNull();
  });

  // The page's own filter was ?ns=, the app's namespace: it switched every
  // page, and its X could never clear it.
  it("switches the app to a release's namespace from its badge, and leaves showing and clearing it to the top bar", async () => {
    state.releases = [podinfo, { ...podinfo, name: "shop-web", namespace: "shop" }];
    useAppStore.setState({ currentContext: "dev", currentNamespace: "all" });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/apps?tab=helm"]}><ScopedHelmPage /></MemoryRouter>
      </QueryClientProvider>,
    );
    const badge = within(screen.getByRole("grid")).getByRole("button", { name: /\bapps$/ });
    fireEvent.click(badge);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(useAppStore.getState().currentNamespace).toBe("apps");
    expect(screen.queryByRole("button", { name: "Clear namespace filter" })).toBeNull();
    expect(screen.getByRole("grid")).not.toHaveTextContent("shop-web");
    // In the namespace already, the badge is its name; elsewhere it says what it does.
    expect(within(screen.getByRole("grid")).queryByRole("button", { name: /\bapps$/ })).toBeNull();
    act(() => useAppStore.getState().setCurrentNamespace("all"));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(within(screen.getByRole("grid")).getByRole("button", { name: /\bshop$/ })).toHaveAccessibleName("Switch to namespace shop");
    useAppStore.setState({ currentContext: "", currentNamespace: "all" });
  });

  it("offers no changes in read-only mode", () => {
    state.readOnly = true;
    renderPage();
    expect(screen.queryByRole("button", { name: /Uninstall/ })).not.toBeInTheDocument();
    openRelease();
    expect(screen.queryByRole("button", { name: "Upgrade" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Uninstall/ })).not.toBeInTheDocument();
  });
});
