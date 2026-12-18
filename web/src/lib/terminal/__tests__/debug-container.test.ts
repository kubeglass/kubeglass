// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/api", () => ({ apiClient: api, P: (s: string) => encodeURIComponent(s) }));

import { debugContainerFor, debugFailure, debuggerProblem, debuggerReadsTargetFiles, debuggerTarget, debuggerWouldReadTargetFiles, kubectlDebugArgs, kubectlDebugCommand, looksShellless, podSecurityLevel, runningDebugger, shellOrDebugger } from "../debug-container";

const pod = (containers: { name: string; target: string; state: object; image?: string }[]) => ({
  data: {
    spec: { ephemeralContainers: containers.map((c) => ({ name: c.name, targetContainerName: c.target || undefined, image: c.image ?? "busybox:latest" })) },
    status: { ephemeralContainerStatuses: containers.map((c) => ({ name: c.name, state: c.state })) },
  },
});

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
});

describe("debug containers", () => {
  it("finds a running one for the container", () => {
    const p = pod([{ name: "debugger-old", target: "app", state: { terminated: { exitCode: 0 } } }, { name: "debugger-1", target: "app", state: { running: {} } }, { name: "debugger-2", target: "web", state: { running: {} } }]).data;
    expect(runningDebugger(p, "app")).toBe("debugger-1");
    expect(runningDebugger(p, "db")).toBeUndefined();
  });

  it("takes one that may read the container's files first", () => {
    const p = pod([{ name: "debugger-1", target: "app", state: { running: {} } }, { name: "debugger-2", target: "app", state: { running: {} } }]).data;
    (p.spec.ephemeralContainers[1] as { securityContext?: object }).securityContext = { capabilities: { add: ["SYS_PTRACE"] } };
    expect(runningDebugger(p, "app")).toBe("debugger-2");
  });

  it("says why one won't start, and nothing while it may", () => {
    expect(debuggerProblem({ waiting: { reason: "ContainerCreating" } })).toBeUndefined();
    expect(debuggerProblem({ waiting: { reason: "ImagePullBackOff", message: "busybox:latest: not found" } })).toBe("ImagePullBackOff: busybox:latest: not found");
    expect(debuggerProblem({ terminated: { reason: "Error", exitCode: 1 } })).toBe("Error");
    expect(debuggerProblem({ terminated: { exitCode: 2 } })).toBe("it exited with code 2");
  });

  it("uses a running one again instead of adding another", async () => {
    api.get.mockResolvedValue(pod([{ name: "debugger-1", target: "app", state: { running: {} } }]));
    await expect(debugContainerFor("shop", "web", "app")).resolves.toBe("debugger-1");
    expect(api.post).not.toHaveBeenCalled();
  });

  it("adds one targeting the container and waits until it runs", async () => {
    api.get
      .mockResolvedValueOnce(pod([]))
      .mockResolvedValueOnce(pod([{ name: "debugger-9", target: "app", state: { running: {} } }]));
    api.post.mockResolvedValue({ data: { containerName: "debugger-9" } });
    await expect(debugContainerFor("shop", "web", "app")).resolves.toBe("debugger-9");
    expect(api.post).toHaveBeenCalledWith("/api/v1/namespaces/shop/pods/web/debug", { target: "app" }, expect.anything());
  });

  it("reads the pod and adds the container on the cluster it is given", async () => {
    api.get
      .mockResolvedValueOnce(pod([]))
      .mockResolvedValueOnce(pod([{ name: "debugger-9", target: "app", state: { running: {} } }]));
    api.post.mockResolvedValue({ data: { containerName: "debugger-9" } });
    await expect(debugContainerFor("shop", "web", "app", undefined, "lab")).resolves.toBe("debugger-9");
    expect(api.get).toHaveBeenCalledWith("/api/v1/namespaces/shop/pods/web", expect.objectContaining({ cluster: "lab" }));
    expect(api.post).toHaveBeenCalledWith("/api/v1/namespaces/shop/pods/web/debug", { target: "app" }, expect.objectContaining({ cluster: "lab" }));
  });

  it("uses one again only for the same image and target, and may have no target", () => {
    const p = pod([
      { name: "debugger-1", target: "app", state: { running: {} } },
      { name: "debugger-2", target: "app", image: "nicolaka/netshoot:latest", state: { running: {} } },
      { name: "debugger-3", target: "", state: { running: {} } },
    ]).data;
    expect(runningDebugger(p, "app", "nicolaka/netshoot:latest")).toBe("debugger-2");
    expect(runningDebugger(p, "app", "busybox:latest")).toBe("debugger-1");
    expect(runningDebugger(p, "app", "alpine:latest")).toBeUndefined();
    expect(runningDebugger(p, "", "busybox:latest")).toBe("debugger-3");
  });

  it("adds one with the image picked, and without a target when there is none", async () => {
    api.get
      .mockResolvedValueOnce(pod([]))
      .mockResolvedValueOnce(pod([{ name: "debugger-9", target: "", image: "nicolaka/netshoot:latest", state: { running: {} } }]));
    api.post.mockResolvedValue({ data: { containerName: "debugger-9" } });
    await expect(debugContainerFor("shop", "web", "", undefined, undefined, { image: " nicolaka/netshoot:latest " })).resolves.toBe("debugger-9");
    expect(api.post).toHaveBeenCalledWith("/api/v1/namespaces/shop/pods/web/debug", { image: "nicolaka/netshoot:latest" }, expect.anything());
  });

  it("says what it waits for, and waits as long as it is asked to", async () => {
    vi.useFakeTimers();
    try {
      api.get.mockResolvedValueOnce(pod([])).mockResolvedValue(pod([{ name: "debugger-9", target: "app", state: { waiting: { reason: "ContainerCreating" } } }]));
      api.post.mockResolvedValue({ data: { containerName: "debugger-9" } });
      const seen: (string | undefined)[] = [];
      const done = debugContainerFor("shop", "web", "app", undefined, undefined, { timeoutMs: 2_500, onWait: (_n, reason) => seen.push(reason) });
      const failed = expect(done).rejects.toThrow("debugger-9 didn't start within 2.5 s");
      await vi.advanceTimersByTimeAsync(4_000);
      await failed;
      expect(seen[0]).toBeUndefined();
      expect(seen).toContain("ContainerCreating");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up at once when it can't join a target that isn't running", async () => {
    api.get
      .mockResolvedValueOnce(pod([]))
      .mockResolvedValueOnce(pod([{ name: "debugger-9", target: "app", state: { waiting: { reason: "RunContainerError", message: "failed to join PID namespace: container is not running" } } }]));
    api.post.mockResolvedValue({ data: { containerName: "debugger-9" } });
    await expect(debugContainerFor("shop", "web", "app")).rejects.toThrow("RunContainerError: failed to join PID namespace");
  });

  it("knows the images that have no shell", () => {
    expect(looksShellless("gcr.io/distroless/static-debian12:nonroot")).toBe(true);
    expect(looksShellless("gcr.io/distroless/base")).toBe(true);
    expect(looksShellless("gcr.io/distroless/static-debian12:debug-nonroot")).toBe(false);
    expect(looksShellless("cgr.dev/chainguard/nginx:latest")).toBe(true);
    expect(looksShellless("cgr.dev/chainguard/nginx:latest-dev")).toBe(false);
    expect(looksShellless("registry.k8s.io/pause:3.10")).toBe(true);
    expect(looksShellless("registry.local:5000/distroless/app@sha256:abc")).toBe(true);
    expect(looksShellless("nginx:1.27")).toBe(false);
    expect(looksShellless(undefined)).toBe(false);
  });

  it("knows whether a debug container reads its target's files", () => {
    const p = {
      spec: {
        securityContext: { runAsUser: 65532 },
        containers: [{ name: "app", image: "gcr.io/distroless/static" }, { name: "web", image: "nginx" }],
        ephemeralContainers: [
          { name: "root", targetContainerName: "app", securityContext: { runAsUser: 0, capabilities: { add: ["SYS_PTRACE"] } } },
          { name: "ptrace", targetContainerName: "app", securityContext: { capabilities: { add: ["SYS_PTRACE"] } } },
          { name: "plain", targetContainerName: "app" },
          { name: "loose" },
        ],
      },
      status: { ephemeralContainerStatuses: ["root", "ptrace", "plain", "loose"].map((name) => ({ name, state: { running: {} } })) },
    };
    expect(debuggerReadsTargetFiles(p, "root")).toBe(true);
    // SYS_PTRACE as the pod's non-root user does nothing.
    expect(debuggerReadsTargetFiles(p, "ptrace")).toBe(false);
    expect(debuggerReadsTargetFiles({ spec: { ephemeralContainers: p.spec.ephemeralContainers } }, "ptrace")).toBe(true);
    expect(debuggerReadsTargetFiles(p, "plain")).toBe(false);
    expect(debuggerTarget(p, "plain")).toBe("app");
    expect(debuggerTarget(p, "loose")).toBeUndefined();
    // The one that reads the files first.
    expect(runningDebugger(p, "app")).toBe("root");
    // A container without a shell opens in its debugger; one with a shell in itself.
    expect(shellOrDebugger(p, "app", false)).toBe("root");
    expect(shellOrDebugger(p, "web", false)).toBe("web");
    expect(shellOrDebugger(p, "web", true)).toBe("web");
  });

  it("knows a debug container reads its target's files as the target's user and group", () => {
    // What Pod Security restricted allows (internal/api restrictedDebugContext).
    const restricted = (runAsUser: number, runAsGroup?: number) => ({
      allowPrivilegeEscalation: false, runAsNonRoot: true, runAsUser, runAsGroup, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" },
    });
    const p = {
      spec: {
        securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true },
        containers: [{ name: "app" }, { name: "web", securityContext: { runAsUser: 2000 } }],
        ephemeralContainers: [
          { name: "same", targetContainerName: "app", securityContext: restricted(1000, 1000) },
          { name: "nonroot", targetContainerName: "app", securityContext: restricted(65532, 65532) },
          { name: "web-same", targetContainerName: "web", securityContext: restricted(2000, 1000) },
          { name: "pods-user", targetContainerName: "app" },
          { name: "pods-user-web", targetContainerName: "web" },
        ],
      },
    };
    expect(debuggerReadsTargetFiles(p, "same")).toBe(true);
    expect(debuggerReadsTargetFiles(p, "nonroot")).toBe(false);
    expect(debuggerReadsTargetFiles(p, "web-same")).toBe(true);
    // No security context: the pod's user and group, which app has and web doesn't.
    expect(debuggerReadsTargetFiles(p, "pods-user")).toBe(true);
    expect(debuggerReadsTargetFiles(p, "pods-user-web")).toBe(false);
    // A group the spec doesn't name comes from the image: it may not be the target's.
    expect(debuggerReadsTargetFiles({ spec: { ...p.spec, securityContext: { runAsUser: 1000 } } }, "same")).toBe(false);
    expect(debuggerReadsTargetFiles({ spec: { ...p.spec, securityContext: { runAsUser: 1000 } } }, "pods-user")).toBe(false);
  });

  it("tells the caller whether the container it added reads the target's files", async () => {
    api.get
      .mockResolvedValueOnce(pod([]))
      .mockResolvedValueOnce(pod([{ name: "debugger-9", target: "app", state: { running: {} } }]));
    api.post.mockResolvedValue({ data: { containerName: "debugger-9", readsTargetFiles: false } });
    const added = vi.fn();
    await debugContainerFor("shop", "web", "app", undefined, undefined, { onAdded: added });
    expect(added).toHaveBeenCalledWith("debugger-9", false);
  });

  it("tells the caller whether the one it uses again reads the target's files", async () => {
    api.get.mockResolvedValueOnce(pod([{ name: "debugger-2", target: "app", state: { running: {} } }]));
    const reused = vi.fn();
    const added = vi.fn();
    await expect(debugContainerFor("shop", "web", "app", undefined, undefined, { onAdded: added, onReused: reused })).resolves.toBe("debugger-2");
    expect(reused).toHaveBeenCalledWith("debugger-2", false);
    expect(added).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("says in kubectl what the server asks for first: root with SYS_PTRACE with a target, nothing more without", () => {
    // kubectl's general profile adds SYS_PTRACE and --custom runs it as root (internal/api debugSecurityContexts).
    expect(kubectlDebugCommand("shop", "web-1", "busybox:latest", "app")).toBe(
      `kubectl debug -it web-1 -n shop --image=busybox:latest --target=app --profile=general --custom=<(echo '{"securityContext":{"runAsUser":0,"runAsNonRoot":false}}')`,
    );
    // Without a target the server adds no security context, as the baseline profile does.
    expect(kubectlDebugCommand("shop", "web-1", "nicolaka/netshoot:latest", "")).toBe("kubectl debug -it web-1 -n shop --image=nicolaka/netshoot:latest --profile=baseline");
  });

  it("writes the JSON to a temporary file for PowerShell, which has no process substitution", () => {
    expect(kubectlDebugCommand("shop", "web-1", "busybox:latest", "app", "powershell")).toBe(
      `$f = [IO.Path]::GetTempFileName(); Set-Content $f '{"securityContext":{"runAsUser":0,"runAsNonRoot":false}}'; `
      + `kubectl debug -it web-1 -n shop --image=busybox:latest --target=app --profile=general "--custom=$f"; Remove-Item $f`,
    );
    // Nothing to write without a target: the same line in every shell.
    expect(kubectlDebugCommand("shop", "web-1", "busybox:latest", "", "powershell")).toBe(kubectlDebugCommand("shop", "web-1", "busybox:latest", ""));
  });

  it("says in kubectl what the server ends up with where the namespace's Pod Security level refuses root", () => {
    const app = { spec: { containers: [{ name: "app" }] } };
    // Baseline: no security context (internal/api debugSecurityContexts' third try).
    expect(kubectlDebugCommand("shop", "web-1", "busybox:latest", "app", "posix", { level: "baseline", pod: app })).toBe(
      "kubectl debug -it web-1 -n shop --image=busybox:latest --target=app --profile=baseline",
    );
    // Restricted: its profile, and a user other than root, since busybox runs as root.
    expect(kubectlDebugCommand("shop", "web-1", "busybox:latest", "app", "posix", { level: "restricted", pod: app })).toBe(
      `kubectl debug -it web-1 -n shop --image=busybox:latest --target=app --profile=restricted --custom=<(echo '{"securityContext":{"runAsUser":65532,"runAsGroup":65532}}')`,
    );
    // The target's user and group, where the pod's spec names them.
    const named = { spec: { securityContext: { runAsUser: 1000, runAsGroup: 3000 }, containers: [{ name: "app", securityContext: { runAsUser: 2000 } }] } };
    expect(kubectlDebugCommand("shop", "web-1", "busybox:latest", "app", "powershell", { level: "restricted", pod: named })).toBe(
      `$f = [IO.Path]::GetTempFileName(); Set-Content $f '{"securityContext":{"runAsUser":2000,"runAsGroup":3000}}'; `
      + `kubectl debug -it web-1 -n shop --image=busybox:latest --target=app --profile=restricted "--custom=$f"; Remove-Item $f`,
    );
    expect(kubectlDebugCommand("shop", "web-1", "busybox:latest", "", "posix", { level: "restricted", pod: { spec: { securityContext: { runAsUser: 1000 } } } })).toBe(
      `kubectl debug -it web-1 -n shop --image=busybox:latest --profile=restricted --custom=<(echo '{"securityContext":{"runAsUser":1000}}')`,
    );
    expect(kubectlDebugCommand("shop", "web-1", "busybox:latest", "app", "posix", { level: "privileged", pod: app })).toBe(kubectlDebugCommand("shop", "web-1", "busybox:latest", "app"));
  });

  // KubeGlass's cluster needn't be kubectl's current context, so the command names it.
  it("names the pod's cluster right after kubectl, quoted for each shell", () => {
    expect(kubectlDebugCommand("shop", "web-1", "busybox:latest", "", "posix", undefined, "kind-dev")).toBe("kubectl --context kind-dev debug -it web-1 -n shop --image=busybox:latest --profile=baseline");
    expect(kubectlDebugArgs("shop", "web-1", "busybox:latest", "", "posix", undefined, "it's prod").slice(0, 3)).toEqual(["kubectl", "--context", "'it'\\''s prod'"]);
    expect(kubectlDebugArgs("shop", "web-1", "busybox:latest", "app", "powershell", undefined, "it's prod")).toContain("'it''s prod'");
  });

  it("splits the kubectl line into the words a shell reads", () => {
    const words = kubectlDebugArgs("shop", "web-1", "busybox:latest", "app");
    expect(words).toEqual(["kubectl", "debug", "-it", "web-1", "-n", "shop", "--image=busybox:latest", "--target=app", "--profile=general", `--custom=<(echo '{"securityContext":{"runAsUser":0,"runAsNonRoot":false}}')`]);
    expect(words.join(" ")).toBe(kubectlDebugCommand("shop", "web-1", "busybox:latest", "app"));
    const ps = kubectlDebugArgs("shop", "web-1", "busybox:latest", "app", "powershell");
    expect(ps.join(" ")).toBe(kubectlDebugCommand("shop", "web-1", "busybox:latest", "app", "powershell"));
    expect(ps).toContain(`'{"securityContext":{"runAsUser":0,"runAsNonRoot":false}}';`);
  });

  it("knows before it starts whether the debug container will read the target's files", () => {
    const named = { spec: { securityContext: { runAsUser: 1000, runAsGroup: 1000 }, containers: [{ name: "app" }, { name: "web", securityContext: { runAsUser: 2000 } }] } };
    const unnamed = { spec: { containers: [{ name: "app" }] } };
    // Root with SYS_PTRACE where nothing refuses it.
    expect(debuggerWouldReadTargetFiles(unnamed, "app", undefined)).toBe(true);
    expect(debuggerWouldReadTargetFiles(unnamed, "app", "privileged")).toBe(true);
    // Else only as the target's user and group.
    expect(debuggerWouldReadTargetFiles(unnamed, "app", "restricted")).toBe(false);
    expect(debuggerWouldReadTargetFiles(named, "app", "restricted")).toBe(true);
    expect(debuggerWouldReadTargetFiles(named, "web", "restricted")).toBe(true);
    expect(debuggerWouldReadTargetFiles(named, "app", "baseline")).toBe(true);
    // Under baseline it runs as the pod's user, not web's own.
    expect(debuggerWouldReadTargetFiles(named, "web", "baseline")).toBe(false);
    expect(debuggerWouldReadTargetFiles(named, "", undefined)).toBe(false);
  });

  it("reads the namespace's Pod Security level from its label", () => {
    expect(podSecurityLevel({ metadata: { labels: { "pod-security.kubernetes.io/enforce": "restricted" } } })).toBe("restricted");
    expect(podSecurityLevel({ metadata: { labels: { "pod-security.kubernetes.io/enforce": "baseline" } } })).toBe("baseline");
    expect(podSecurityLevel({ metadata: { labels: { "pod-security.kubernetes.io/warn": "restricted" } } })).toBeUndefined();
    expect(podSecurityLevel(undefined)).toBeUndefined();
  });

  it("says what to do when admission refuses the debug container", () => {
    const refused = (errorCode: string, message: string) => Object.assign(new Error(message), { errorCode });
    const psa = debugFailure(refused("pod_security_refused", `Pod Security "restricted:latest" refused this change to pod "web-1": runAsNonRoot != true (pod or container "app" must set securityContext.runAsNonRoot=true)`));
    expect(psa.reason).toMatch(/^Pod Security "restricted:latest" refused/);
    expect(psa.hint).toMatch(/pod-security\.kubernetes\.io\/enforce/);
    expect(debugFailure(refused("admission_refused", `admission webhook "validate.kyverno.svc-fail" refused this change to pod "web-1": no`)).hint).toMatch(/policy/);
    expect(debugFailure(refused("forbidden", "your Kubernetes permissions do not allow access to pod \"web-1\""))).toEqual({ reason: "your Kubernetes permissions do not allow access to pod \"web-1\"" });
    expect(debugFailure("ImagePullBackOff")).toEqual({ reason: "ImagePullBackOff" });
  });

  it("gives up with the reason when the image can't be pulled", async () => {
    api.get
      .mockResolvedValueOnce(pod([]))
      .mockResolvedValueOnce(pod([{ name: "debugger-9", target: "app", state: { waiting: { reason: "ErrImagePull" } } }]));
    api.post.mockResolvedValue({ data: { containerName: "debugger-9" } });
    await expect(debugContainerFor("shop", "web", "app")).rejects.toThrow("ErrImagePull");
  });
});
