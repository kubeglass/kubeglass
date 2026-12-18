// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { deploymentRevisions } from "../RollbackDialog";

const rs = (name: string, owner: string, revision?: string, image = "web:1", cause?: string, uid = `uid-${owner}`) => ({
  metadata: {
    name,
    annotations: {
      ...(revision ? { "deployment.kubernetes.io/revision": revision } : {}),
      ...(cause ? { "kubernetes.io/change-cause": cause } : {}),
    },
    ownerReferences: [{ kind: "Deployment", name: owner, uid }],
  },
  spec: { template: { spec: { containers: [{ name: "web", image }] } } },
});

describe("deploymentRevisions", () => {
  it("lists the Deployment's ReplicaSets as revisions, newest first", () => {
    const revisions = deploymentRevisions([
      rs("web-a", "web", "1", "web:1.0"),
      rs("web-c", "web", "3", "web:1.2", "kubectl set image"),
      rs("other-x", "other", "7"),
      rs("web-b", "web", "2", "web:1.1"),
    ], "web");
    expect(revisions.map((r) => [r.revision, r.replicaSet, r.images[0]])).toEqual([
      [3, "web-c", "web:1.2"],
      [2, "web-b", "web:1.1"],
      [1, "web-a", "web:1.0"],
    ]);
    expect(revisions[0]?.changeCause).toBe("kubectl set image");
  });

  it("skips ReplicaSets without a revision", () => {
    expect(deploymentRevisions([rs("web-a", "web")], "web")).toEqual([]);
  });

  // Matched by name, another namespace's web (or a web deleted before)
  // lent its revisions.
  it("matches the ReplicaSets by the Deployment's uid", () => {
    const revisions = deploymentRevisions([
      rs("web-a", "web", "1", "web:1.0", undefined, "uid-shop-web"),
      rs("web-b", "web", "2", "web:2.0", undefined, "uid-billing-web"),
    ], "web", "uid-billing-web");
    expect(revisions.map((r) => r.replicaSet)).toEqual(["web-b"]);
  });
});
