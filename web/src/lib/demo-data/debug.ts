// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The demo's debug containers (POST /pods/{pod}/debug): each is added to
 * its pod, running, so the pod's page and the dock show it as they would
 * on a cluster. They last until the page reloads. No demo namespace has a
 * Pod Security level, so one with a target runs as root with SYS_PTRACE,
 * as the server's first try, and reads its target's files.
 */

interface DemoDebugger { name: string; image: string; targetContainerName?: string; startedAt: string }

const added = new Map<string, DemoDebugger[]>();

const key = (namespace: string, pod: string) => `${namespace}/${pod}`;

/** Adds a debug container to a demo pod, as handleDebugPod answers. */
export function demoAddDebugContainer(namespace: string, pod: string, body: unknown) {
  const req = (body ?? {}) as { image?: string; target?: string };
  const image = req.image || "busybox:latest";
  const list = added.get(key(namespace, pod)) ?? [];
  const name = `debugger-${(list.length + 1).toString(16).padStart(8, "0")}`;
  list.push({ name, image, targetContainerName: req.target || undefined, startedAt: new Date().toISOString() });
  added.set(key(namespace, pod), list);
  return { containerName: name, podName: pod, namespace, image, readsTargetFiles: !!req.target };
}

/** What the server asks for first for a debug container with a target (internal/api debugSecurityContexts). */
const ROOT_WITH_PTRACE = { runAsUser: 0, runAsNonRoot: false, capabilities: { add: ["SYS_PTRACE"] } };

/** A demo pod with the debug containers added to it. */
export function withDemoDebugContainers<T extends { spec?: object; status?: object }>(namespace: string, pod: string, obj: T): T {
  const list = added.get(key(namespace, pod));
  if (!list?.length) return obj;
  return {
    ...obj,
    spec: {
      ...obj.spec,
      ephemeralContainers: list.map((d) => ({
        name: d.name, image: d.image, command: ["/bin/sh"], stdin: true, tty: true,
        ...(d.targetContainerName && { targetContainerName: d.targetContainerName, securityContext: ROOT_WITH_PTRACE }),
      })),
    },
    status: {
      ...obj.status,
      ephemeralContainerStatuses: list.map((d) => ({ name: d.name, image: d.image, ready: false, restartCount: 0, state: { running: { startedAt: d.startedAt } } })),
    },
  };
}
