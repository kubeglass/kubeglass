// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DebugContainerModule from "@/lib/terminal/debug-container";

const debug = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("@/lib/terminal/debug-container", async (importOriginal) => ({
  ...(await importOriginal<typeof DebugContainerModule>()),
  debugContainerFor: (...args: unknown[]) => debug.fn(...args),
}));
const exec = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("@/stores/terminalStore", () => ({ useTerminalStore: { getState: () => ({ requestPodExec: exec.fn }) } }));
const toast = vi.hoisted(() => ({ warning: vi.fn() }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));
// The namespaces the app lists, with their labels.
const namespaces = vi.hoisted(() => ({ list: [] as { metadata: { name: string; labels?: Record<string, string> } }[] }));
vi.mock("@/hooks/kube-query/resource-hooks", async (orig) => ({
  ...(await orig<object>()),
  useNamespaces: (opts?: { select?: (list: unknown[]) => unknown }) => ({ data: opts?.select ? opts.select(namespaces.list) : namespaces.list }),
}));
const enforce = (level: string) => {
  namespaces.list = [{ metadata: { name: "shop", labels: { "pod-security.kubernetes.io/enforce": level } } }];
};
const platform = vi.hoisted(() => ({ windows: false }));
vi.mock("@/lib/utils", async (orig) => ({
  ...(await orig<object>()),
  get isWindows() { return platform.windows; },
}));

import { DebugContainerDialog, type DebugPod } from "../DebugContainerDialog";

const pod = (states: Record<string, boolean>, ephemeral: { name: string; image: string; target?: string; root?: boolean }[] = [], runsAs?: { runAsUser?: number; runAsGroup?: number }): DebugPod => ({
  metadata: { name: "web-1", namespace: "shop" },
  spec: {
    ...(runsAs && { securityContext: runsAs }),
    containers: Object.keys(states).map((name) => ({ name })),
    ephemeralContainers: ephemeral.map((e) => ({
      name: e.name,
      image: e.image,
      targetContainerName: e.target,
      ...(e.root && { securityContext: { runAsUser: 0, capabilities: { add: ["SYS_PTRACE"] } } }),
    })),
  },
  status: {
    containerStatuses: Object.entries(states).map(([name, running]) => ({ name, state: running ? { running: {} } : {} })),
    ephemeralContainerStatuses: ephemeral.map((e) => ({ name: e.name, state: { running: {} } })),
  },
});

/** The kubectl line as it shows, and as it copies. */
const kubectlLine = (dialog: HTMLElement) => dialog.querySelector("code")!;

function show(data: DebugPod, container?: string) {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DebugContainerDialog open onClose={onClose} namespace="shop" pod="web-1" container={container} podData={data} />
    </QueryClientProvider>,
  );
  return { onClose, dialog: screen.getByRole("dialog", { name: "Debug web-1" }) };
}

beforeEach(() => {
  platform.windows = false;
  namespaces.list = [{ metadata: { name: "shop" } }];
  debug.fn.mockReset();
  exec.fn.mockReset();
  toast.warning.mockReset();
});

describe("DebugContainerDialog", () => {
  it("starts busybox targeting the container and opens its shell in the dock", async () => {
    debug.fn.mockResolvedValue("debugger-1");
    const { onClose, dialog } = show(pod({ app: true, sidecar: true }), "app");
    expect(within(dialog).getByRole("radio", { name: /busybox:latest/ })).toHaveProperty("checked", true);
    expect(within(dialog).getByRole("combobox", { name: "Target container" })).toHaveProperty("value", "app");
    expect(kubectlLine(dialog).textContent).toMatch(/^kubectl debug -it web-1 -n shop --image=busybox:latest --target=app --profile=general --custom=/);
    // Which kubectl it needs, and what the server does where root is refused.
    expect(within(dialog).getByText(/kubectl 1\.31 or later/)).toHaveTextContent("--profile=general, --profile=baseline and then --profile=restricted");
    // Its flags don't break at their hyphens.
    expect([...within(dialog).getByText(/kubectl 1\.31 or later/).querySelectorAll("span.whitespace-nowrap")].map((s) => s.textContent)).toEqual(["--profile=general", "--profile=baseline", "--profile=restricted"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Start and open shell" }));
    await waitFor(() => expect(exec.fn).toHaveBeenCalledWith("shop", "web-1", "debugger-1"));
    expect(debug.fn).toHaveBeenCalledWith("shop", "web-1", "app", expect.any(AbortSignal), undefined, expect.objectContaining({ image: "busybox:latest" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("on Windows gives the kubectl line in a form PowerShell runs", () => {
    platform.windows = true;
    const { dialog } = show(pod({ app: true }), "app");
    const line = kubectlLine(dialog);
    expect(line.textContent).toMatch(/^\$f = \[IO\.Path\]::GetTempFileName\(\); Set-Content \$f '\{.*\}'; kubectl debug .* "--custom=\$f"; Remove-Item \$f$/);
    expect(line.textContent).not.toContain("<(");
    expect(within(dialog).getByText(/kubectl 1\.31 or later/)).toHaveTextContent("in PowerShell");
  });

  it("breaks the kubectl line between the words a shell reads, and copies it whole", () => {
    const { dialog } = show(pod({ app: true }), "app");
    const line = kubectlLine(dialog);
    const words = [...line.querySelectorAll("span")];
    // Each word is a box of its own, broken inside only when wider than the line.
    expect(words.map((w) => w.textContent)).toEqual(["kubectl", "debug", "-it", "web-1", "-n", "shop", "--image=busybox:latest", "--target=app", "--profile=general", `--custom=<(echo '{"securityContext":{"runAsUser":0,"runAsNonRoot":false}}')`]);
    for (const w of words) expect(w).toHaveClass("inline-block", "max-w-full");
    expect(line).not.toHaveClass("break-words");
    // Selecting it copies the same text as the button.
    expect(line.textContent).toBe(words.map((w) => w.textContent).join(" "));
  });

  it("under Pod Security restricted gives its profile and says the debug container can't read the files", () => {
    enforce("restricted");
    const { dialog } = show(pod({ app: true }), "app");
    expect(kubectlLine(dialog).textContent).toBe(
      `kubectl debug -it web-1 -n shop --image=busybox:latest --target=app --profile=restricted --custom=<(echo '{"securityContext":{"runAsUser":65532,"runAsGroup":65532}}')`,
    );
    expect(within(dialog).getByText(/kubectl 1\.31 or later/)).toHaveTextContent("Pod Security level is restricted, so KubeGlass asks for what --profile=restricted does, as user 65532");
    expect(within(dialog).getByText("It sees app's processes but can't read its files: Pod Security restricted here refuses root with SYS_PTRACE, and it doesn't run as app's user and group.")).toBeTruthy();
    expect(within(dialog).queryByText(/its files under \/proc\/1\/root/)).toBeNull();
  });

  it("under Pod Security restricted runs as the target's user and group where the pod names them, and reads its files", () => {
    enforce("restricted");
    const { dialog } = show(pod({ app: true }, [], { runAsUser: 1000, runAsGroup: 1000 }), "app");
    expect(kubectlLine(dialog).textContent).toContain(`--profile=restricted --custom=<(echo '{"securityContext":{"runAsUser":1000,"runAsGroup":1000}}')`);
    expect(within(dialog).getByText("It sees app's processes, and its files under /proc/1/root/.")).toBeTruthy();
  });

  it("under Pod Security baseline gives its profile", () => {
    enforce("baseline");
    const { dialog } = show(pod({ app: true }), "app");
    expect(kubectlLine(dialog).textContent).toBe("kubectl debug -it web-1 -n shop --image=busybox:latest --target=app --profile=baseline");
    expect(within(dialog).getByText(/Pod Security level is baseline/)).toHaveTextContent("--profile=baseline");
    expect(within(dialog).getByText(/can't read its files: Pod Security baseline here/)).toBeTruthy();
  });

  it("takes another image, and checks it looks like one", async () => {
    debug.fn.mockResolvedValue("debugger-2");
    const { dialog } = show(pod({ app: true }));
    fireEvent.click(within(dialog).getByRole("radio", { name: /nicolaka\/netshoot/ }));
    expect(within(dialog).getByText(/--image=nicolaka\/netshoot:latest/)).toBeTruthy();
    const other = within(dialog).getByRole("textbox", { name: "Another image to run" });
    fireEvent.change(other, { target: { value: "my tools" } });
    expect(within(dialog).getByRole("radio", { name: /Another image/ })).toHaveProperty("checked", true);
    expect(within(dialog).getByText(/An image reference has no spaces/)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Start and open shell" })).toHaveProperty("disabled", true);
    fireEvent.change(other, { target: { value: "registry.local/tools:2" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Start and open shell" }));
    await waitFor(() => expect(debug.fn).toHaveBeenCalledWith("shop", "web-1", "app", expect.any(AbortSignal), undefined, expect.objectContaining({ image: "registry.local/tools:2" })));
  });

  it("starts with no target when the container isn't running, and says why a target would fail", () => {
    const { dialog } = show(pod({ app: false }), "app");
    const target = within(dialog).getByRole("combobox", { name: "Target container" });
    expect(target).toHaveProperty("value", "");
    expect(within(dialog).getByText("It shares the pod's network and sees no container's processes or files.")).toBeTruthy();
    fireEvent.change(target, { target: { value: "app" } });
    expect(within(dialog).getByText(/app isn't running now, and a debug container that targets it fails to start/)).toBeTruthy();
  });

  it("opens the shell of one already running for the same image and target", () => {
    const { dialog } = show(pod({ app: true }, [{ name: "debugger-7", image: "busybox:latest", target: "app", root: true }]));
    expect(within(dialog).getByText("debugger-7 already runs this image for this target; its shell opens again.")).toBeTruthy();
    expect(within(dialog).getByText("It sees app's processes, and its files under /proc/1/root/.")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Open its shell" })).toBeTruthy();
  });

  it("says up front when the running one can't read the target's files", () => {
    const { dialog } = show(pod({ app: true }, [{ name: "debugger-7", image: "busybox:latest", target: "app" }]));
    expect(within(dialog).getByText(/debugger-7 can't read app's files: it runs neither as root with SYS_PTRACE/)).toBeTruthy();
    expect(within(dialog).queryByText(/its files under \/proc\/1\/root/)).toBeNull();
  });

  it("says what the container waits for while it starts", async () => {
    let finish: (name: string) => void = () => {};
    debug.fn.mockImplementation((_ns, _pod, _c, _signal, _cluster, opts: { onWait: (n: string, r?: string) => void }) => new Promise<string>((resolve) => {
      opts.onWait("debugger-3", "ContainerCreating");
      finish = resolve;
    }));
    const { dialog } = show(pod({ app: true }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Start and open shell" }));
    expect(await within(dialog).findByText("debugger-3 is starting: ContainerCreating.")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Starting…" })).toHaveProperty("disabled", true);
    finish("debugger-3");
    await waitFor(() => expect(exec.fn).toHaveBeenCalledWith("shop", "web-1", "debugger-3"));
  });

  it("says while it starts that the new one can't read the target's files, and again as its shell opens", async () => {
    let finish: (name: string) => void = () => {};
    debug.fn.mockImplementation((_ns, _pod, _c, _signal, _cluster, opts: { onAdded: (n: string, reads: boolean) => void }) => new Promise<string>((resolve) => {
      opts.onAdded("debugger-4", false);
      finish = resolve;
    }));
    const { dialog } = show(pod({ app: true }), "app");
    fireEvent.click(within(dialog).getByRole("button", { name: "Start and open shell" }));
    const said = "debugger-4 can't read app's files: it runs neither as root with SYS_PTRACE, which Pod Security baseline and restricted refuse, nor as app's user and group. Its shell works; Files shows its own files.";
    expect(await within(dialog).findByText(said)).toBeTruthy();
    expect(toast.warning).not.toHaveBeenCalled();
    finish("debugger-4");
    await waitFor(() => expect(exec.fn).toHaveBeenCalledWith("shop", "web-1", "debugger-4"));
    expect(toast.warning).toHaveBeenCalledWith(said);
  });

  it("says nothing of the sort when the new one reads them", async () => {
    debug.fn.mockImplementation(async (_ns, _pod, _c, _signal, _cluster, opts: { onAdded: (n: string, reads: boolean) => void }) => {
      opts.onAdded("debugger-5", true);
      return "debugger-5";
    });
    const { dialog } = show(pod({ app: true }), "app");
    fireEvent.click(within(dialog).getByRole("button", { name: "Start and open shell" }));
    await waitFor(() => expect(exec.fn).toHaveBeenCalledWith("shop", "web-1", "debugger-5"));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("says why it didn't start", async () => {
    debug.fn.mockRejectedValue(new Error("ImagePullBackOff: not found"));
    const { dialog } = show(pod({ app: true }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Start and open shell" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Couldn't start a debug container: ImagePullBackOff: not found");
    expect(exec.fn).not.toHaveBeenCalled();
  });

  it("says what admission refused and what to do about it", async () => {
    debug.fn.mockRejectedValue(Object.assign(new Error(`admission webhook "validate.kyverno.svc-fail" refused this change to pod "web-1": image tag latest is not allowed`), { errorCode: "admission_refused" }));
    const { dialog } = show(pod({ app: true }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Start and open shell" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(`Couldn't start a debug container: admission webhook "validate.kyverno.svc-fail" refused this change to pod "web-1": image tag latest is not allowed`);
    expect(alert).toHaveTextContent("A cluster admin can let debug containers through that policy.");
  });
});
