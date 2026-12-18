// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { buildApplications, findApplication } from "../applications";
import { helmObjects, manifestDiff, releaseApplication } from "../helm-manifest";

const before = `---
# Source: podinfo/templates/service.yaml
apiVersion: v1
kind: Service
metadata:
  name: web
  namespace: shop
spec:
  ports: [{ port: 9898 }]
---
# Source: podinfo/templates/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 1
---
# Source: podinfo/templates/hpa.yaml
apiVersion: autoscaling/v2beta2
kind: HorizontalPodAutoscaler
metadata:
  name: web
`;

describe("helmObjects", () => {
  it("lists each object with the template it came from", () => {
    const objs = helmObjects(before);
    expect(objs.map((o) => [o.kind, o.namespace, o.name, o.source])).toEqual([
      ["Service", "shop", "web", "podinfo/templates/service.yaml"],
      ["Deployment", "shop", "web", "podinfo/templates/deployment.yaml"],
      ["HorizontalPodAutoscaler", undefined, "web", "podinfo/templates/hpa.yaml"],
    ]);
  });

  it("leaves out empty and broken documents", () => {
    expect(helmObjects("---\n# Source: x.yaml\n---\nkind: [\n---\nkind: ConfigMap\nmetadata: {name: c}\n")).toHaveLength(1);
  });
});

describe("manifestDiff", () => {
  it("finds added, changed, removed and unchanged objects", () => {
    const after = `${before
      .replace("replicas: 1", "replicas: 2")
      .replace(/---\n# Source: podinfo\/templates\/service.yaml[\s\S]*?(?=---)/, "")
       }---\napiVersion: v1\nkind: ServiceAccount\nmetadata:\n  name: web\n  namespace: shop\n`;
    const d = manifestDiff(before, after);
    expect(d.changed.map((o) => o.kind)).toEqual(["Deployment"]);
    expect(d.added.map((o) => o.kind)).toEqual(["ServiceAccount"]);
    expect(d.removed.map((o) => o.kind)).toEqual(["Service"]);
    expect(d.unchanged).toBe(1);
  });

  it("puts objects that name no namespace in the release's", () => {
    const named = before.replace(/name: web\n$/, "name: web\n  namespace: shop\n");
    expect(manifestDiff(before, named, "shop")).toMatchObject({ added: [], changed: [], removed: [], unchanged: 3 });
    expect(manifestDiff(before, named).added.map((o) => o.kind)).toEqual(["HorizontalPodAutoscaler"]);
  });

  it("ignores formatting and the template comments", () => {
    const reformatted = before.replace("ports: [{ port: 9898 }]", "ports:\n    - port: 9898").replaceAll("# Source: podinfo", "# Source: renamed");
    expect(manifestDiff(before, reformatted)).toMatchObject({ added: [], changed: [], removed: [], unchanged: 3 });
  });
});

// The Helm page's "Objects and pods" asked for source=helm; a release Flux's helm-controller
// installed has Flux's labels on what it makes, its application is Flux's, and the link
// found nothing.
describe("releaseApplication", () => {
  const deployment = (labels: Record<string, string>) =>
    `---\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: podinfo\n  labels:\n${Object.entries(labels).map(([k, v]) => `    ${k}: ${v}`).join("\n")}\nspec:\n  template:\n    spec:\n      containers: [{ name: podinfo, image: "podinfo:6.7.0" }]\n`;
  /** The application the Applications page builds from the release's workloads, as Helm installs them. */
  const installed = (manifest: string, release: { name: string; namespace: string }) => {
    const deployments = helmObjects(manifest, undefined, release.namespace).filter((o) => o.kind === "Deployment").map((o) => {
      const meta = o.object.metadata as { labels?: Record<string, string> };
      return {
        ...o.object,
        metadata: { ...meta, namespace: o.namespace ?? release.namespace, annotations: { "meta.helm.sh/release-name": release.name, "meta.helm.sh/release-namespace": release.namespace } },
        status: { replicas: 1, readyReplicas: 1, availableReplicas: 1 },
      };
    });
    return buildApplications({ deployments });
  };

  it.each([
    ["Helm", { app: "podinfo" }, "helm"],
    ["Flux", { app: "podinfo", "helm.toolkit.fluxcd.io/name": "podinfo", "helm.toolkit.fluxcd.io/namespace": "flux-system" }, "flux"],
  ])("names the application of a release %s installed as the Applications page has it", (_, labels, source) => {
    const release = { name: "podinfo", namespace: "apps" };
    const manifest = deployment(labels);
    const app = releaseApplication(manifest, release)!;
    expect(app.source?.kind).toBe(source);
    expect(findApplication(installed(manifest, release), app.namespace, app.name, app.source?.kind)?.name).toBe("podinfo");
  });

  it("has none for a release with no workloads", () => {
    expect(releaseApplication("---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: settings\n", { name: "web", namespace: "apps" })).toBeUndefined();
  });
});
