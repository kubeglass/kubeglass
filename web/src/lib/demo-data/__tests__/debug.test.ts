// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { debuggerReadsTargetFiles } from "@/lib/terminal/debug-container";

import { getDemoResponse } from "../../demo-data";
import { demoAddDebugContainer, withDemoDebugContainers } from "../debug";

type Pod = Parameters<typeof debuggerReadsTargetFiles>[0] & { spec: { ephemeralContainers?: { name: string; securityContext?: object }[] } };

describe("demo debug containers", () => {
  it("read their target's files, as root with SYS_PTRACE where nothing refuses it", () => {
    const added = demoAddDebugContainer("shop", "api-1", { target: "api" });
    expect(added.readsTargetFiles).toBe(true);
    // A pod-level user, as distroless pods have, doesn't apply to it.
    const pod = withDemoDebugContainers("shop", "api-1", { spec: { securityContext: { runAsUser: 65532 }, containers: [{ name: "api" }] }, status: {} }) as Pod;
    expect(pod.spec.ephemeralContainers?.find((c) => c.name === added.containerName)?.securityContext).toEqual({ runAsUser: 0, runAsNonRoot: false, capabilities: { add: ["SYS_PTRACE"] } });
    expect(debuggerReadsTargetFiles(pod, added.containerName)).toBe(true);
  });

  it("have nothing to read without a target", () => {
    const added = demoAddDebugContainer("shop", "api-2", {});
    expect(added.readsTargetFiles).toBe(false);
    const pod = withDemoDebugContainers("shop", "api-2", { spec: {}, status: {} }) as Pod;
    expect(pod.spec.ephemeralContainers?.[0]?.securityContext).toBeUndefined();
  });

  it("show on the pod's next read, which the demo had cached, so the dialog sees them start", () => {
    const path = "/api/v1/namespaces/production/pods/api-gateway-7b9f4c6d8-xq2lm";
    type Read = { data?: { spec?: { ephemeralContainers?: { name: string }[] }; status?: { ephemeralContainerStatuses?: { name: string; state?: { running?: unknown } }[] } } };
    expect(getDemoResponse<Read>(path).data?.spec?.ephemeralContainers).toBeUndefined();
    const added = getDemoResponse<{ data: { containerName: string; readsTargetFiles: boolean } }>(`${path}/debug`, { method: "POST", body: { target: "api-gateway" } });
    expect(added.data.readsTargetFiles).toBe(true);
    const pod = getDemoResponse<Read>(path).data;
    expect(pod?.spec?.ephemeralContainers?.map((c) => c.name)).toEqual([added.data.containerName]);
    expect(pod?.status?.ephemeralContainerStatuses?.[0]?.state?.running).toBeTruthy();
  });
});
