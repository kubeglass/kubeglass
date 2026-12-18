// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { capSquares, containersLabel, type ContainerSquare, containerStateText, podContainers, problemContainerName } from "../pod-containers";
import type { PodLike } from "../pod-status";

type Status = NonNullable<NonNullable<PodLike["status"]>["containerStatuses"]>[number];

const pod = (containers: Status[], init: (Status & { sidecar?: boolean })[] = [], phase = "Running"): PodLike => ({
  spec: {
    containers: containers.map((c) => ({ name: c.name })),
    initContainers: init.map((c) => ({ name: c.name, ...(c.sidecar && { restartPolicy: "Always" }) })),
  },
  status: { phase, containerStatuses: containers, initContainerStatuses: init.map(({ sidecar: _s, ...c }) => c) },
});

const running = (name: string, ready = true): Status => ({ name, ready, restartCount: 0, state: { running: {} } });
const waiting = (name: string, reason?: string, restartCount = 0): Status => ({ name, ready: false, restartCount, state: { waiting: { reason } } });
const exited = (name: string, exitCode: number, reason?: string): Status => ({ name, ready: false, restartCount: 0, state: { terminated: { exitCode, reason } } });

describe("podContainers", () => {
  it("reads each container's state from its status", () => {
    const { main } = podContainers(pod([
      running("web"),
      running("probe", false),
      waiting("starting", "ContainerCreating"),
      waiting("crash", "CrashLoopBackOff", 14),
      waiting("pull", "ImagePullBackOff"),
      waiting("config", "CreateContainerConfigError"),
      exited("job", 0, "Completed"),
      exited("oom", 137, "OOMKilled"),
      { name: "new" },
    ]));
    expect(main.map((c) => [c.name, c.state])).toEqual([
      ["web", "ready"],
      ["probe", "notReady"],
      ["starting", "waiting"],
      ["crash", "error"],
      ["pull", "error"],
      ["config", "error"],
      ["job", "done"],
      ["oom", "failed"],
      ["new", "unknown"],
    ]);
    expect(main[3]).toMatchObject({ reason: "CrashLoopBackOff", restarts: 14 });
    expect(main[7]).toMatchObject({ reason: "OOMKilled", exitCode: 137 });
  });

  it("keeps how a waiting container last exited", () => {
    const crash: Status = { ...waiting("app", "CrashLoopBackOff", 3), lastState: { terminated: { exitCode: 1, reason: "Error" } } };
    expect(podContainers(pod([crash])).main[0]!.lastExit).toEqual({ reason: "Error", exitCode: 1 });
  });

  it("shows init containers, first, only while the pod starts or one failed, and sidecars always", () => {
    const starting = podContainers(pod([waiting("app", "PodInitializing")], [exited("migrate", 0, "Completed"), running("seed", false)], "Pending"));
    expect(starting.init.map((c) => [c.name, c.role, c.state])).toEqual([["migrate", "init", "done"], ["seed", "init", "running"]]);

    const failed = podContainers(pod([waiting("app", "PodInitializing")], [exited("migrate", 1, "Error")], "Pending"));
    expect(failed.init.map((c) => c.state)).toEqual(["failed"]);

    const started = podContainers(pod([running("app")], [exited("migrate", 0, "Completed"), { ...running("mesh"), sidecar: true }]));
    expect(started.init.map((c) => [c.name, c.role])).toEqual([["mesh", "sidecar"]]);
    expect(started.main.map((c) => c.name)).toEqual(["app"]);
  });

  it("works from the statuses alone when the pod has no spec", () => {
    expect(podContainers({ status: { containerStatuses: [running("app")] } }).main.map((c) => c.name)).toEqual(["app"]);
  });
});

describe("stopped containers", () => {
  it("reads a finished pod's stopped sidecar and a deleted pod's containers as stopped, not failed", () => {
    const job = pod([exited("job", 0, "Completed")], [{ ...exited("proxy", 137, "Error"), sidecar: true }], "Succeeded");
    expect(podContainers(job).init.map((c) => c.state)).toEqual(["stopped"]);
    expect(containersLabel(podContainers(job), 0, 1)).toBe("0 of 1 ready; job: Completed");

    // A Job pod whose own container failed stops its sidecar just the same: the failure is the job's.
    const failedJob = pod([exited("job", 1, "Error")], [{ ...exited("proxy", 143, "Error"), sidecar: true }], "Failed");
    expect(podContainers(failedJob).init.map((c) => c.state)).toEqual(["stopped"]);
    expect(podContainers(failedJob).main.map((c) => c.state)).toEqual(["failed"]);
    expect(containersLabel(podContainers(failedJob), 0, 1)).toBe("0 of 1 ready; job: Error");

    const deleting: PodLike = { ...pod([exited("web", 143, "Error")]), metadata: { deletionTimestamp: "2026-10-11T10:00:00Z" } };
    const [web] = podContainers(deleting).main;
    expect(web!.state).toBe("stopped");
    expect(containerStateText(web!)).toBe("Stopped: Error, exit code 143");

    // In a pod that runs on, the same exit is a failure.
    expect(podContainers(pod([exited("web", 143, "Error")])).main[0]!.state).toBe("failed");
  });
});

describe("containersLabel", () => {
  it("says when one of the pod's own containers has finished", () => {
    const c = podContainers(pod([exited("app", 0, "Completed"), running("proxy")]));
    expect(containersLabel(c, 1, 2)).toBe("1 of 2 ready; app: Completed");
  });

  it("says the count, then each container that isn't as it should be", () => {
    const c = podContainers(pod([running("web"), running("api"), waiting("sidecar", "CrashLoopBackOff", 14)]));
    expect(containersLabel(c, 2, 3)).toBe("2 of 3 ready; sidecar: CrashLoopBackOff, 14 restarts");
  });

  it("names init containers and sidecars as such, and a container's state when it has no reason", () => {
    const c = podContainers(pod([waiting("app")], [running("migrate", false), { ...running("mesh", false), sidecar: true }], "Pending"));
    expect(containersLabel(c, 0, 1)).toBe("0 of 1 ready; migrate (init): Running; mesh (sidecar): Running, not ready; app: Waiting");
  });

  it("is only the count when every container is fine", () => {
    expect(containersLabel(podContainers(pod([running("web")])), 1, 1)).toBe("1 of 1 ready");
  });
});

describe("containerStateText", () => {
  it("says what the container is doing in a few words", () => {
    const [ready, notReady, crash, done, failed] = podContainers(pod([running("a"), running("b", false), waiting("c", "CrashLoopBackOff"), exited("d", 0, "Completed"), exited("e", 2)])).main;
    expect(containerStateText(ready!)).toBe("Running, ready");
    expect(containerStateText(notReady!)).toBe("Running, not ready");
    expect(containerStateText(crash!)).toBe("Waiting: CrashLoopBackOff");
    expect(containerStateText(done!)).toBe("Completed, exit code 0");
    expect(containerStateText(failed!)).toBe("Exited, exit code 2");
  });
});

describe("capSquares", () => {
  const nine = podContainers(pod(["app", "a", "b", "c", "d", "e", "f", "g", "h"].map((n) => running(n))));

  it("shows every square up to the cap", () => {
    const four = podContainers(pod(["a", "b", "c", "d"].map((n) => running(n))));
    expect(capSquares(four, 4).hidden).toEqual([]);
  });

  it("past the cap, shows one fewer and counts the rest", () => {
    const shown = capSquares(nine, 4);
    expect(shown.main.map((c) => c.name)).toEqual(["app", "a", "b"]);
    expect(shown.hidden).toHaveLength(6);
  });

  it("keeps a container that runs before ones that haven't started", () => {
    const starting = podContainers(pod(["a", "b", "c", "d"].map((n) => waiting(n, "PodInitializing")), [running("migrate", false)], "Pending"));
    const shown = capSquares(starting, 4);
    expect(shown.init.map((c) => c.name)).toEqual(["migrate"]);
    expect(shown.main.map((c) => c.name)).toEqual(["a", "b"]);
  });

  it("keeps the squares of containers in trouble, in spec order", () => {
    const list = ["app", "a", "b", "c", "d", "e", "f", "g", "sidecar"].map((n) => (n === "sidecar" ? waiting(n, "CrashLoopBackOff") : n === "e" ? running(n, false) : running(n)));
    const shown = capSquares(podContainers(pod(list)), 4);
    expect(shown.main.map((c: ContainerSquare) => c.name)).toEqual(["app", "e", "sidecar"]);
    expect(shown.hidden.every((c) => c.state === "ready")).toBe(true);
  });
});

describe("problemContainerName", () => {
  // A crash-looping native sidecar read as an init container failing although the pod had started.
  it("names a native sidecar as a sidecar, in a pod and in a workload's or CronJob's pods", () => {
    const sidecar = { initContainers: [{ name: "proxy", restartPolicy: "Always" }, { name: "migrate" }] };
    expect(problemContainerName({ spec: sidecar }, "proxy")).toBe("proxy (sidecar)");
    expect(problemContainerName({ spec: sidecar }, "migrate")).toBe("migrate");
    expect(problemContainerName({ spec: { template: { spec: sidecar } } }, "proxy")).toBe("proxy (sidecar)");
    expect(problemContainerName({ spec: { jobTemplate: { spec: { template: { spec: sidecar } } } } }, "proxy")).toBe("proxy (sidecar)");
    expect(problemContainerName(undefined, "app")).toBe("app");
  });
});

