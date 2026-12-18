// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { KubeAction } from "../permissions";
import { KUBE_ACTION_MAP, kubeActionLabel, neededGrant } from "../permissions";

const locales = import.meta.glob<{ permissionGate: { actions: Record<string, string> } }>(
  "../../i18n/locales/*.json",
  { eager: true, import: "default" },
);

describe("kubeActionLabel", () => {
  it("labels aliased kinds with the mapped action", () => {
    expect(kubeActionLabel("persistentvolumeclaim:delete" as KubeAction)).toBe("delete PVCs");
    expect(kubeActionLabel("pod:exec")).toBe("open a shell in pods");
  });

  it("has a label for every action in every locale", () => {
    for (const [file, messages] of Object.entries(locales)) {
      const labels = messages.permissionGate.actions;
      for (const action of Object.keys(KUBE_ACTION_MAP)) {
        expect(labels[action], `${file}: ${action}`).toBeTruthy();
      }
    }
  });
});

describe("neededGrant", () => {
  it("says the verb on the resource, with its group and subresource, and where", () => {
    expect(neededGrant({ verb: "update", resource: "deployments", group: "apps", subresource: "scale", namespace: "shop" })).toBe("Needs permission to update deployments.apps/scale in shop");
    expect(neededGrant({ verb: "patch", resource: "nodes" })).toBe("Needs permission to patch nodes across the cluster");
  });
});
