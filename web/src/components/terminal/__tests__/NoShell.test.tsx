// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import type * as DebugContainerModule from "@/lib/terminal/debug-container";
import { hasNoShell } from "@/lib/terminal/no-shell";
import { useAppStore } from "@/stores/appStore";
import { useTerminalStore } from "@/stores/terminalStore";

const debug = vi.hoisted(() => ({ fn: vi.fn() }));
const toast = vi.hoisted(() => ({ warning: vi.fn() }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));
vi.mock("@/lib/terminal/debug-container", async (orig) => ({
  debugFailure: (await orig<typeof DebugContainerModule>()).debugFailure,
  debugContainerFor: (...args: unknown[]) => debug.fn(...args),
  TARGET_ROOT: "/proc/1/root/",
}));
// Whether the user may add a debug container (pod:debug), and what was asked.
const perms = vi.hoisted(() => ({ allowed: true, asked: [] as { actions: string[]; ctx: object }[] }));
vi.mock("@/hooks/security/usePermissions", () => ({
  usePermissions: (actions: string[], ctx: object) => {
    perms.asked.push({ actions, ctx });
    return {
      can: () => perms.allowed,
      tooltip: () => (perms.allowed ? undefined : "Permission denied: Debug pod"),
      result: () => (perms.allowed ? undefined : { allowed: false }),
      loading: false,
    };
  },
}));

import { NoShell } from "../NoShell";

function Where() {
  const l = useLocation();
  return <div data-testid="where">{l.pathname + l.search}</div>;
}

function renderNoShell(props: Partial<Parameters<typeof NoShell>[0]> = {}) {
  const onRetry = vi.fn();
  const view = render(
    <MemoryRouter>
      <Routes>
        <Route path="*" element={<><NoShell namespace="shop" pod="echo-1" container="echo" shell="" onRetry={onRetry} {...props} /><Where /></>} />
      </Routes>
    </MemoryRouter>,
  );
  return { onRetry, ...view };
}

// A new mock each time: a cleared one leaves its rejected promises unhandled in this Vitest.
beforeEach(() => {
  debug.fn = vi.fn();
  toast.warning.mockReset();
  perms.allowed = true;
  perms.asked = [];
});
afterEach(() => useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false }));

describe("NoShell", () => {
  it("says the image has no shell and opens one in a debug container instead", async () => {
    debug.fn.mockResolvedValue("debugger-1");
    const { onRetry } = renderNoShell();
    expect(screen.getByRole("heading", { name: "This image has no shell" })).toBeInTheDocument();
    // "kubectl debug --target" doesn't break at the flag's hyphens.
    expect(screen.getByText(/A debug container is a busybox container/).querySelector("span.whitespace-nowrap")).toHaveTextContent("--target");
    fireEvent.click(screen.getByRole("button", { name: "Debug container" }));
    expect(screen.getByRole("button", { name: /Starting debug container/ })).toBeDisabled();
    await waitFor(() => expect(onRetry).toHaveBeenCalledWith({ container: "debugger-1" }));
    expect(debug.fn).toHaveBeenCalledWith("shop", "echo-1", "echo", expect.any(AbortSignal), undefined, expect.objectContaining({ onAdded: expect.any(Function) }));
  });

  it("remembers the container has no shell, and says when the debug container can't read its files", async () => {
    debug.fn.mockImplementation(async (_ns: string, _pod: string, _c: string, _s: AbortSignal, _cl: string, opts: { onAdded: (n: string, reads: boolean) => void }) => {
      opts.onAdded("debugger-2", false);
      return "debugger-2";
    });
    useAppStore.setState({ currentContext: "colima" });
    renderNoShell();
    expect(hasNoShell("colima", "shop", "echo-1", "echo")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Debug container" }));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith("debugger-2 can't read echo's files: it runs neither as root with SYS_PTRACE, which Pod Security baseline and restricted refuse, nor as echo's user and group. Its shell works; Files shows its own files."));
  });

  it("says why when the debug container doesn't start", async () => {
    debug.fn.mockImplementation(async () => { throw new Error("ImagePullBackOff"); });
    const { onRetry } = renderNoShell();
    fireEvent.click(screen.getByRole("button", { name: "Debug container" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't start a debug container: ImagePullBackOff");
    expect(debug.fn).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Debug container" })).toBeEnabled();
  });

  it("says what admission refused and what to do", async () => {
    debug.fn.mockImplementation(async () => {
      throw Object.assign(new Error(`Pod Security "restricted:latest" refused this change to pod "echo-1": runAsNonRoot != true (pod or container "echo" must set securityContext.runAsNonRoot=true)`), { errorCode: "pod_security_refused" });
    });
    renderNoShell();
    fireEvent.click(screen.getByRole("button", { name: "Debug container" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(`Couldn't start a debug container: Pod Security "restricted:latest" refused this change to pod "echo-1": runAsNonRoot != true`);
    expect(alert).toHaveTextContent("pod-security.kubernetes.io/enforce");
    expect(alert).not.toHaveTextContent("permissions");
  });

  it("offers a debug container only where the user may add one, as the pod's Debug", () => {
    perms.allowed = false;
    renderNoShell({ cluster: "lab" });
    for (const name of ["Debug container", "Files"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(debug.fn).not.toHaveBeenCalled();
    // Logs need no debug container.
    expect(screen.getByRole("button", { name: "Logs" })).toBeEnabled();
    // Asked of the tab's cluster, for this pod.
    expect(perms.asked).toContainEqual({ actions: ["pod:debug"], ctx: { namespace: "shop", name: "echo-1", cluster: "lab" } });
  });

  it("browses the files through the debug container, and opens the logs in the dock", async () => {
    debug.fn.mockResolvedValue("debugger-1");
    renderNoShell();
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/resources/pods/shop/echo-1?tab=shell&view=files&container=debugger-1&path=%2Fproc%2F1%2Froot%2F"));
    fireEvent.click(screen.getByRole("button", { name: "Logs" }));
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({ type: "pod-logs", namespace: "shop", pod: "echo-1", container: "echo" });
  });

  it("opens the files of a debug container that can't read the target's at its own root", async () => {
    debug.fn.mockImplementation(async (_ns: string, _pod: string, _c: string, _s: AbortSignal, _cl: string, opts: { onAdded: (n: string, reads: boolean) => void }) => {
      opts.onAdded("debugger-3", false);
      return "debugger-3";
    });
    renderNoShell();
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/resources/pods/shop/echo-1?tab=shell&view=files&container=debugger-3"));
    expect(screen.getByTestId("where").textContent).not.toContain("path=");
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("debugger-3 can't read echo's files"));
  });

  it("on a tab of another cluster than the app shows, does all of it on that cluster", async () => {
    debug.fn.mockResolvedValue("debugger-1");
    renderNoShell({ cluster: "lab" });
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    // The pod's page on lab, which the app switches to first.
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("container=debugger-1&path=%2Fproc%2F1%2Froot%2F&ctx=lab"));
    expect(debug.fn).toHaveBeenCalledWith("shop", "echo-1", "echo", expect.any(AbortSignal), "lab", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Logs" }));
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({ type: "pod-logs", pod: "echo-1", clusterContext: "lab" });
  });

  it("offers the shell the image has when the one asked for isn't there", () => {
    const { onRetry } = renderNoShell({ shell: "bash" });
    expect(screen.getByRole("heading", { name: "This container has no bash" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use the shell it has" }));
    expect(onRetry).toHaveBeenCalledWith({ anyShell: true });
  });

  it("has no accessibility violations", async () => {
    const { container } = renderNoShell();
    expect(await axe(container)).toHaveNoViolations();
  });
});
