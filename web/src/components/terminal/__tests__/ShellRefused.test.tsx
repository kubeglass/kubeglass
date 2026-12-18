// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import type * as AuthModule from "@/lib/auth";
import { setAuthSession } from "@/lib/auth";
import type * as DebugContainerModule from "@/lib/terminal/debug-container";
import type { ExecRefusal } from "@/lib/terminal/exec-close";
import { useAppStore } from "@/stores/appStore";
import { useTerminalStore } from "@/stores/terminalStore";

const signIn = vi.hoisted(() => ({ redirect: vi.fn() }));
vi.mock("@/lib/auth", async (orig) => ({
  ...(await orig<typeof AuthModule>()),
  redirectToSignIn: (...args: unknown[]) => signIn.redirect(...args),
}));
const debug = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { warning: vi.fn() } }));
vi.mock("@/lib/terminal/debug-container", async (orig) => ({
  debugFailure: (await orig<typeof DebugContainerModule>()).debugFailure,
  debugContainerFor: (...args: unknown[]) => debug.fn(...args),
}));
// The pod a refused shell reads, to tell a container that stopped from one that never ran.
const pod = vi.hoisted((): { status: unknown } => ({ status: { status: { phase: "Running", containerStatuses: [{ name: "app", state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 1 } } }] } } }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get: () => Promise.resolve({ data: pod.status }) } }));
// Whether the user may add a debug container (pod:debug).
const perms = vi.hoisted(() => ({ allowed: true }));
vi.mock("@/hooks/security/usePermissions", () => ({
  usePermissions: () => ({
    can: () => perms.allowed,
    tooltip: () => (perms.allowed ? undefined : "Permission denied: Debug pod"),
    result: () => (perms.allowed ? undefined : { allowed: false }),
    loading: false,
  }),
}));

import { ShellRefused } from "../ShellRefused";

function Where() {
  const l = useLocation();
  return <div data-testid="where">{l.pathname + l.search}</div>;
}

function renderRefused(refusal: ExecRefusal, props: { container?: string; cluster?: string } = {}) {
  const onRetry = vi.fn();
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <Routes>
          <Route path="*" element={<><ShellRefused refusal={refusal} namespace="shop" pod="web-1" container="app" onRetry={onRetry} {...props} /><Where /></>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { onRetry, ...view };
}

beforeEach(() => {
  debug.fn = vi.fn();
  signIn.redirect.mockReset();
  perms.allowed = true;
});
afterEach(() => {
  setAuthSession(null);
  useAppStore.setState({ impersonation: null });
  useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false });
});

describe("ShellRefused", () => {
  it("says the pod is gone, with the cluster's words, and goes to the namespace's pods", () => {
    const { onRetry } = renderRefused({ code: "pod_not_found", detail: 'pods "web-1" not found', container: "app" });
    expect(screen.getByRole("heading", { name: "web-1 doesn't exist any more" })).toBeInTheDocument();
    expect(screen.getByText('pods "web-1" not found')).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledWith({});
    fireEvent.click(screen.getByRole("button", { name: "Pods in shop" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/resources/pods?ns=shop");
  });

  it("opens the pod's default container instead of one it doesn't have", () => {
    const { onRetry } = renderRefused({ code: "container_not_found", container: "debugger-1" }, { container: "debugger-1" });
    expect(screen.getByRole("heading", { name: "web-1 has no container named debugger-1" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open the default container" }));
    expect(onRetry).toHaveBeenCalledWith({ container: null });
  });

  it("opens the logs of a container that isn't running, on the tab's cluster", () => {
    const { onRetry } = renderRefused({ code: "container_not_running", container: "app" }, { cluster: "lab" });
    expect(screen.getByRole("heading", { name: "app isn't running" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Logs" }));
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({ type: "pod-logs", namespace: "shop", pod: "web-1", container: "app", clusterContext: "lab" });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledWith({});
  });

  it("sends a container that never started to the pod's events, since it has no logs", async () => {
    pod.status = { status: { phase: "Pending", containerStatuses: [{ name: "app", state: { waiting: { reason: "ContainerCreating" } } }] } };
    renderRefused({ code: "container_not_running", container: "app" });
    expect(await screen.findByRole("heading", { name: "app hasn't started" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Logs" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Events" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/resources/pods/shop/web-1?tab=events");
    pod.status = { status: { phase: "Running", containerStatuses: [] } };
  });

  it("starts another debug container for the container one that exited debugged, and opens its shell", async () => {
    debug.fn.mockResolvedValue("debugger-2");
    const { onRetry } = renderRefused({ code: "container_not_running", container: "debugger-1", target: "app" }, { container: "debugger-1" });
    expect(screen.getByRole("heading", { name: "The debug container debugger-1 has exited" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New debug container" }));
    expect(screen.getByRole("button", { name: /Starting debug container/ })).toBeDisabled();
    await waitFor(() => expect(onRetry).toHaveBeenCalledWith({ container: "debugger-2" }));
    expect(debug.fn).toHaveBeenCalledWith("shop", "web-1", "app", expect.any(AbortSignal), undefined, expect.anything());
    // Its logs are the exited one's.
    fireEvent.click(screen.getByRole("button", { name: "Logs" }));
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({ type: "pod-logs", container: "debugger-1" });
  });

  it("says why another debug container didn't start, and offers one only where the user may add it", async () => {
    debug.fn.mockImplementation(async () => { throw new Error("ImagePullBackOff"); });
    const refusal: ExecRefusal = { code: "container_not_running", container: "debugger-1", target: "app" };
    const { onRetry, unmount } = renderRefused(refusal);
    fireEvent.click(screen.getByRole("button", { name: "New debug container" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't start a debug container: ImagePullBackOff");
    expect(onRetry).not.toHaveBeenCalled();
    unmount();

    perms.allowed = false;
    renderRefused(refusal);
    fireEvent.click(screen.getByRole("button", { name: "New debug container" }));
    expect(screen.getByRole("button", { name: "New debug container" })).toBeDisabled();
    expect(debug.fn).toHaveBeenCalledOnce();
  });

  it("names the permission RBAC refused, for whom the user acts as", () => {
    useAppStore.setState({ impersonation: { user: "system:serviceaccount:shop:viewer", groups: [] } });
    renderRefused({ code: "forbidden", verb: "create", resource: "pods/exec", detail: 'pods "web-1" is forbidden: User "system:serviceaccount:shop:viewer" cannot create resource "pods/exec"' });
    expect(screen.getByRole("heading", { name: "You may not open a shell in web-1" })).toBeInTheDocument();
    expect(screen.getByText("A shell needs permission to create pods/exec in shop, and system:serviceaccount:shop:viewer, whom you act as, doesn't have it.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in again" })).not.toBeInTheDocument();
  });

  it("names the user, not the Act As identity, for a shell on another cluster", () => {
    useAppStore.setState({ impersonation: { user: "system:serviceaccount:shop:viewer", groups: [] } });
    renderRefused({ code: "forbidden", verb: "create", resource: "pods/exec", detail: 'pods "web-1" is forbidden: User "alice" cannot create resource "pods/exec"' }, { cluster: "lab" });
    expect(screen.getByText("A shell needs permission to create pods/exec in shop, and your Kubernetes user doesn't have it. Ask your cluster admin for it.")).toBeInTheDocument();
    expect(screen.queryByText(/whom you act as/)).not.toBeInTheDocument();
  });

  it("sends an ended session to the sign-in page, and offers no sign-in for credentials it can't renew", () => {
    setAuthSession({ mode: "oidc", signedIn: true });
    const { unmount } = renderRefused({ code: "sign_in_required" });
    expect(screen.getByRole("heading", { name: "Your session ended" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    expect(signIn.redirect).toHaveBeenCalledWith("expired");
    unmount();

    // KubeGlass's own credentials: there is nothing to sign in to.
    renderRefused({ code: "unauthorized", detail: "Unauthorized" });
    expect(screen.getByText("The cluster refused the credentials KubeGlass uses for it. Whoever runs KubeGlass can check them.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in again" })).not.toBeInTheDocument();
    expect(screen.queryByText("Unauthorized")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  // The server's other codes: the title, what the cluster said where it
  // says more, and the buttons, the first of them the main one.
  it.each<[string, ExecRefusal, string | undefined, string, string[]]>([
    ["token", { code: "unauthorized", detail: "Unauthorized" }, undefined, "The cluster no longer accepts your token", ["Sign in again"]],
    ["local", { code: "unauthorized", detail: "token has expired" }, "token has expired", "Credentials refused", ["Try again"]],
    ["local", { code: "api_unreachable", detail: "dial tcp 10.0.0.1:6443: connect: connection refused" }, "dial tcp 10.0.0.1:6443: connect: connection refused", "The cluster didn't answer", ["Try again"]],
    ["local", { code: "node_unreachable", detail: "error dialing backend: dial tcp 10.0.0.5:10250: i/o timeout" }, "error dialing backend: dial tcp 10.0.0.5:10250: i/o timeout", "The pod's node didn't answer", ["Try again"]],
    ["local", { code: "exec_refused", detail: 'admission webhook "no-exec.example.com" denied the request' }, undefined, "The cluster refused the shell", ["Try again"]],
  ])("in %s mode says %j in plain words", (mode, refusal, detail, title, buttons) => {
    setAuthSession({ mode, signedIn: true });
    renderRefused(refusal);
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    if (detail) expect(screen.getByText(detail)).toHaveClass("font-mono");
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(buttons);
    expect(screen.getAllByRole("button")[0]).toHaveClass("kg-btn-primary");
  });

  it("says what the credential plugin said", () => {
    renderRefused({ code: "credentials_failed", detail: "exec: executable aws failed with exit code 255" });
    expect(screen.getByRole("heading", { name: "The credential plugin failed" })).toBeInTheDocument();
    expect(screen.getByText("exec: executable aws failed with exit code 255")).toBeInTheDocument();
  });

  it("has no accessibility violations", async () => {
    const { container } = renderRefused({ code: "container_not_running", container: "debugger-1", target: "app", detail: 'container not found ("debugger-1")' });
    expect(await axe(container)).toHaveNoViolations();
  });
});
