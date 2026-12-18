// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { type ChangeGuard, gitopsOwner, guardForClusters } from "@/lib/change-guard";
import type { ClusterMarks } from "@/lib/cluster-marks";

/** The guard for a change on one cluster, the one the app shows. */
const guardFor = (guard: ChangeGuard, cluster: string, marks: ClusterMarks) => guardForClusters(guard, [{ cluster, marks }], cluster);

const argo = { metadata: { labels: { "argocd.argoproj.io/instance": "shop" } } };
const flux = { metadata: { labels: { "kustomize.toolkit.fluxcd.io/name": "apps" } } };
const plain = { metadata: { labels: { app: "web" } } };
const prod = { production: true, guessed: false, readOnly: false };
const dev = { production: false, guessed: false, readOnly: false };

describe("gitopsOwner", () => {
  it("reads Argo CD's label or tracking annotation and Flux's labels", () => {
    expect(gitopsOwner(argo.metadata)).toEqual({ tool: "argocd", name: "shop" });
    expect(gitopsOwner({ annotations: { "argocd.argoproj.io/tracking-id": "payments:apps/Deployment:shop/api" } })).toEqual({ tool: "argocd", name: "payments" });
    expect(gitopsOwner(flux.metadata)).toEqual({ tool: "flux", kind: "Kustomization", name: "apps" });
    expect(gitopsOwner({ labels: { "helm.toolkit.fluxcd.io/name": "redis" } })).toEqual({ tool: "flux", kind: "HelmRelease", name: "redis" });
    expect(gitopsOwner(plain.metadata)).toBeUndefined();
    expect(gitopsOwner(undefined)).toBeUndefined();
  });
});

describe("guardFor", () => {
  it("names a production cluster, and asks for a name before deleting there", () => {
    const g = guardFor({ destructive: true, typeName: "web" }, "shop-eu", prod);
    expect(g.notices).toEqual([{ kind: "production", cluster: "shop-eu", guessed: false, text: "shop-eu is a production cluster." }]);
    expect(g.typeText).toBe("web");
    expect(guardFor({ destructive: true }, "shop-eu", prod).typeText).toBe("shop-eu");
    expect(guardFor({}, "shop-eu", prod).typeText).toBeUndefined();
  });

  it("says when production is only a guess from the name", () => {
    expect(guardFor({}, "shop-prod", { ...prod, guessed: true }).notices[0]!.text).toBe("shop-prod looks like a production cluster from its name.");
  });

  it("asks nothing extra on a cluster that isn't production", () => {
    expect(guardFor({ destructive: true, typeName: "web" }, "lab", dev)).toEqual({ notices: [] });
  });

  it("says Argo CD or Flux can put a change back", () => {
    expect(guardFor({ objects: [argo] }, "lab", dev).notices).toEqual([
      { kind: "gitops", text: "Argo CD manages this object for application shop. Its next sync can put back what Git has; to keep this change, make it in Git." },
    ]);
    expect(guardFor({ objects: [flux] }, "lab", dev).notices[0]!.text).toMatch(/^Flux manages this object for Kustomization apps\./);
    expect(guardFor({ objects: [argo, plain, flux] }, "lab", dev).notices[0]!.text).toMatch(/^Argo CD or Flux manages 2 of these objects/);
    expect(guardFor({ objects: [plain] }, "lab", dev).notices).toEqual([]);
  });
});

describe("guardForClusters", () => {
  it("says Helm puts back what the release holds, unless Flux applies the release", () => {
    const helm = { metadata: { annotations: { "meta.helm.sh/release-name": "web" } } };
    const oldChart = { metadata: { labels: { "app.kubernetes.io/managed-by": "Helm", "app.kubernetes.io/instance": "legacy" } } };
    const fluxHelm = { metadata: { labels: { "helm.toolkit.fluxcd.io/name": "web" }, annotations: { "meta.helm.sh/release-name": "web" } } };
    expect(guardFor({ objects: [helm] }, "dev", dev).notices.map((n) => n.text)).toEqual([
      "Helm manages this object for release web. The next helm upgrade puts back what the release holds; to keep this change, make it in the release, or roll the release back from its history.",
    ]);
    expect(guardFor({ objects: [oldChart] }, "dev", dev).notices[0]?.text).toContain("release legacy");
    expect(guardFor({ objects: [fluxHelm] }, "dev", dev).notices.map((n) => n.text).join(" ")).not.toContain("helm upgrade");
    expect(guardFor({ objects: [helm, oldChart, plain] }, "dev", dev).notices.map((n) => n.text)).toEqual([
      "Helm manages 2 of these objects and puts back what its releases hold on the next helm upgrade; to keep this change, make it in the releases.",
    ]);
  });

  it("says where a change runs when it isn't the current cluster", () => {
    expect(guardForClusters({}, [{ cluster: "lab-eu", marks: dev }], "lab").notices).toEqual([
      { kind: "cluster", text: "This runs on lab-eu, not on the current cluster (lab)." },
    ]);
    expect(guardForClusters({}, [{ cluster: "lab", marks: dev }], "lab").notices).toEqual([]);
  });

  it("names every cluster of a change across several, and each production one", () => {
    const g = guardForClusters({ destructive: true }, [{ cluster: "lab", marks: dev }, { cluster: "shop-eu", marks: prod }], "lab");
    expect(g.notices.map((n) => n.kind)).toEqual(["cluster", "production"]);
    expect(g.notices[0]!.text).toBe("This runs on 2 clusters: lab, shop-eu.");
    expect(g.notices[1]).toMatchObject({ cluster: "shop-eu", text: "shop-eu is a production cluster." });
    // On production a delete asks for that cluster's name, whichever cluster is current.
    expect(g.typeText).toBe("shop-eu");
  });
});
