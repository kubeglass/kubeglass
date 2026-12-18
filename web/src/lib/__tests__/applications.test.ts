// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { Summary } from "@/kinds/types";

import {
  appHref,
  appIdentity,
  appVerdict,
  buildApplications,
  findApplication,
  groupAcrossNamespaces,
  imageTag,
  logTargets,
  mainLogTarget,
  partOf,
  templateRefs,
  withServerProblems,
} from "../applications";

const tpl = (labels: Record<string, string>, image = "ghcr.io/acme/shop:2.4.1") => ({ metadata: { labels }, spec: { containers: [{ image }] } });
const deploy = (namespace: string, name: string, meta: { labels?: Record<string, string>; annotations?: Record<string, string> }, podLabels: Record<string, string>, ready = 1, replicas = 1) => ({
  metadata: { namespace, name, ...meta, creationTimestamp: "2026-09-01T00:00:00Z" },
  spec: { replicas, template: tpl(podLabels) },
  status: { readyReplicas: ready, updatedReplicas: replicas },
});
const hashLabel = (owner: { kind: string; name: string }): Record<string, string> => (owner.kind === "ReplicaSet" ? { "pod-template-hash": owner.name.split("-").pop()! } : {});
const runningPod = (namespace: string, name: string, owner: { kind: string; name: string }) => ({
  metadata: { namespace, name, ownerReferences: [owner], labels: hashLabel(owner) },
  spec: { containers: [{ name: "app" }] },
  status: { phase: "Running", containerStatuses: [{ name: "app", ready: true, restartCount: 0, state: { running: {} } }] },
});
const crashingPod = (namespace: string, name: string, owner: { kind: string; name: string }) => ({
  metadata: { namespace, name, ownerReferences: [owner], labels: hashLabel(owner) },
  spec: { containers: [{ name: "app" }] },
  status: {
    phase: "Running",
    containerStatuses: [{ name: "app", ready: false, restartCount: 7, state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 5m0s restarting failed container" } } }],
  },
});

describe("appIdentity", () => {
  it("puts a Helm release first, whatever its charts' labels say", () => {
    expect(appIdentity({
      name: "prometheus-grafana",
      labels: { "app.kubernetes.io/name": "grafana", "app.kubernetes.io/part-of": "kube-prometheus-stack", "helm.sh/chart": "grafana-8.0.0" },
      annotations: { "meta.helm.sh/release-name": "prometheus" },
    })).toEqual({ name: "prometheus", source: { kind: "helm", name: "prometheus", chart: "grafana-8.0.0" } });
  });

  it("reads Argo CD's tracking annotation", () => {
    expect(appIdentity({ name: "api", annotations: { "argocd.argoproj.io/tracking-id": "shop:apps/Deployment:shop/api" } }))
      .toEqual({ name: "shop", source: { kind: "argocd", name: "shop" }, scope: "argocd" });
  });

  it("says where a Helm release or a Flux object lives, which may not be the workload's namespace", () => {
    expect(appIdentity({ name: "agent", annotations: { "meta.helm.sh/release-name": "obs", "meta.helm.sh/release-namespace": "monitoring" } }))
      .toEqual({ name: "obs", source: { kind: "helm", name: "obs" }, scope: "monitoring" });
    expect(appIdentity({ name: "api", labels: { "kustomize.toolkit.fluxcd.io/name": "apps", "kustomize.toolkit.fluxcd.io/namespace": "flux-system" } }))
      .toEqual({ name: "api", source: { kind: "flux", name: "apps" }, scope: "flux-system" });
  });

  it("says when Flux applied it", () => {
    expect(appIdentity({ name: "api", labels: { "kustomize.toolkit.fluxcd.io/name": "apps", "app.kubernetes.io/part-of": "shop" } }))
      .toEqual({ name: "shop", source: { kind: "flux", name: "apps" } });
  });

  it("falls back to the app labels, then the workload's own name, and says which label", () => {
    expect(appIdentity({ name: "web-7", labels: { app: "web" } })).toEqual({ name: "web", label: "app=web" });
    expect(appIdentity({ name: "lonely" })).toEqual({ name: "lonely" });
  });
});

describe("imageTag", () => {
  it("handles registries with ports, digests and no tag", () => {
    expect(imageTag("registry.local:5000/team/app:1.2")).toBe("1.2");
    expect(imageTag("nginx:1.27@sha256:abc")).toBe("1.27");
    expect(imageTag("registry.local:5000/team/app")).toBeUndefined();
    expect(imageTag("nginx")).toBeUndefined();
  });
});

describe("buildApplications", () => {
  const shopLabels = { "app.kubernetes.io/part-of": "shop" };
  const input = {
    deployments: [
      deploy("shop", "api", { labels: { ...shopLabels, "app.kubernetes.io/version": "3.1.0" } }, { app: "api", ...shopLabels }, 1, 2),
      deploy("shop", "web", { labels: shopLabels }, { app: "web", ...shopLabels }),
      deploy("blog", "ghost", { labels: { app: "ghost" } }, { app: "ghost" }),
    ],
    statefulSets: [
      { metadata: { namespace: "shop", name: "db", labels: shopLabels }, spec: { replicas: 0, template: tpl({ app: "db" }) }, status: {} },
    ],
    pods: [
      runningPod("shop", "api-5d8f7c9b6d-a", { kind: "ReplicaSet", name: "api-5d8f7c9b6d" }),
      crashingPod("shop", "api-5d8f7c9b6d-b", { kind: "ReplicaSet", name: "api-5d8f7c9b6d" }),
      runningPod("blog", "ghost-77f9c-x", { kind: "ReplicaSet", name: "ghost-77f9c" }),
    ],
    services: [
      { metadata: { namespace: "shop", name: "web" }, spec: { selector: { app: "web" } } },
      { metadata: { namespace: "blog", name: "web" }, spec: { selector: { app: "web" } } },
      { metadata: { namespace: "shop", name: "external" }, spec: {} },
    ],
    ingresses: [{
      metadata: { namespace: "shop", name: "shop" },
      spec: {
        tls: [{ hosts: ["shop.example.com"] }],
        rules: [
          { host: "shop.example.com", http: { paths: [{ path: "/", backend: { service: { name: "web" } } }] } },
          { host: "admin.example.com", http: { paths: [{ path: "/admin", backend: { service: { name: "web" } } }] } },
        ],
      },
    }],
  };
  const apps = buildApplications(input, Date.parse("2026-10-01T00:00:00Z"));

  it("groups workloads by what they're part of, per namespace", () => {
    expect(apps.map((a) => a.key)).toEqual(["shop/shop", "blog/ghost"]);
    expect(apps[0]!.components.map((c) => `${c.kind}/${c.name}`)).toEqual(["Deployment/api", "Deployment/web", "StatefulSet/db"]);
  });

  it("finds pods through their ReplicaSet, and puts apps with crashing pods first", () => {
    const shop = apps[0]!;
    expect(shop).toMatchObject({ pods: 2, readyPods: 1, restarts: 7, health: "error" });
    expect(shop.problems).toEqual([{ problem: "CrashLoop", pods: ["api-5d8f7c9b6d-b"], message: expect.stringContaining("back-off") }]);
  });

  it("counts a StatefulSet scaled to zero as fine", () => {
    expect(apps[0]!.components.find((c) => c.name === "db")).toMatchObject({ status: "Ready", health: "ok" });
  });

  it("links services by selector in the same namespace, and the URLs their ingresses serve", () => {
    expect(apps[0]!.services).toEqual(["web"]);
    expect(apps[0]!.urls).toEqual(["https://shop.example.com", "http://admin.example.com/admin"]);
    expect(apps[1]!.services).toEqual([]);
  });

  it("takes the version label, or else the image tag", () => {
    expect(apps[0]!.version).toBe("3.1.0");
    expect(apps[1]!.version).toBe("2.4.1");
  });

  it("keeps a Helm release apart from a Deployment that shares its name", () => {
    const helm = deploy("shop", "web-podinfo", { labels: { "helm.sh/chart": "podinfo-6.7.0" }, annotations: { "meta.helm.sh/release-name": "web" } }, { app: "podinfo" });
    const plain = deploy("shop", "web", { labels: { app: "web" } }, { app: "web" });
    const got = buildApplications({ deployments: [plain, helm] });
    expect(got.map((a) => [a.key, a.source?.kind])).toEqual([["shop/web", undefined], ["shop/web@helm", "helm"]]);
  });

  // policy/v1: an empty selector ({}) covers every pod in the namespace; no selector covers none.
  it("relates a disruption budget with an empty selector to every application in its namespace", () => {
    const pdbs = [
      { metadata: { namespace: "shop", name: "all-pods" }, spec: { selector: {} } },
      { metadata: { namespace: "shop", name: "no-selector" }, spec: {} },
      { metadata: { namespace: "blog", name: "elsewhere" }, spec: { selector: {} } },
    ];
    const [web] = buildApplications({ deployments: [deploy("shop", "web", { labels: { app: "web" } }, { app: "web" })], podDisruptionBudgets: pdbs });
    expect(web!.related.filter((r) => r.kind === "PodDisruptionBudget").map((r) => r.name)).toEqual(["all-pods"]);
  });

  // An evicted pod stays until someone deletes it, and its ReplicaSet has
  // replaced it: kubectl and the Deployment say 3/3, so does the application.
  it("leaves pods that ended out of its pod count and keeps their problems", () => {
    const rs = { kind: "ReplicaSet", name: "web-5c6b" };
    const evicted = (name: string) => ({
      metadata: { namespace: "shop", name, ownerReferences: [rs], labels: hashLabel(rs) },
      spec: { containers: [{ name: "app" }] },
      status: { phase: "Failed", reason: "Evicted", message: "The node was low on resource: memory." },
    });
    const job = { kind: "Job", name: "report-29012345" };
    const failedJobPod = {
      metadata: { namespace: "shop", name: "report-29012345-x", ownerReferences: [job] },
      spec: { containers: [{ name: "app" }] },
      status: { phase: "Failed", containerStatuses: [{ name: "app", ready: false, restartCount: 0, state: { terminated: { reason: "Error", exitCode: 1 } } }] },
    };
    const [web] = buildApplications({
      deployments: [deploy("shop", "web", { labels: { "app.kubernetes.io/part-of": "shop" } }, { app: "web" }, 3, 3)],
      cronJobs: [{ metadata: { namespace: "shop", name: "report", labels: { "app.kubernetes.io/part-of": "shop" } }, spec: { jobTemplate: { spec: { template: tpl({ app: "report" }) } } } }],
      pods: [
        runningPod("shop", "web-5c6b-a", rs), runningPod("shop", "web-5c6b-b", rs), runningPod("shop", "web-5c6b-c", rs),
        evicted("web-5c6b-d"), evicted("web-5c6b-e"), failedJobPod,
      ],
    }, Date.parse("2026-10-01T00:00:00Z"));
    expect(web).toMatchObject({ pods: 3, readyPods: 3 });
    expect(web!.problems.find((p) => p.problem === "Evicted")?.pods).toEqual(["web-5c6b-d", "web-5c6b-e"]);
  });
});

describe("templateRefs", () => {
  it("finds the ConfigMaps and Secrets a pod template uses, once each", () => {
    expect(templateRefs({
      spec: {
        initContainers: [{ envFrom: [{ secretRef: { name: "db" } }] }],
        containers: [{
          envFrom: [{ configMapRef: { name: "settings" } }],
          env: [{ valueFrom: { secretKeyRef: { name: "db" } } }, { valueFrom: { configMapKeyRef: { name: "flags" } } }],
        }],
        volumes: [{ configMap: { name: "settings" } }, { secret: { secretName: "tls" } }, { projected: { sources: [{ configMap: { name: "ca" } }] } }],
        imagePullSecrets: [{ name: "registry" }],
      },
    })).toEqual([
      { kind: "Secret", name: "db" },
      { kind: "ConfigMap", name: "settings" },
      { kind: "ConfigMap", name: "flags" },
      { kind: "Secret", name: "tls" },
      { kind: "ConfigMap", name: "ca" },
      { kind: "Secret", name: "registry" },
    ]);
  });
});

describe("an application's page", () => {
  const web = deploy("shop", "web", { labels: { app: "web" } }, { app: "web" });
  (web.spec.template.spec.containers[0] as Record<string, unknown>).envFrom = [{ configMapRef: { name: "web-config" } }];
  const helm = deploy("shop", "web-podinfo", { labels: { "helm.sh/chart": "podinfo-6.7.0" }, annotations: { "meta.helm.sh/release-name": "web" } }, { app: "podinfo" });
  const input = {
    deployments: [web, helm],
    cronJobs: [{ metadata: { namespace: "shop", name: "report", labels: { app: "web" } }, spec: { jobTemplate: { spec: { template: tpl({ app: "report" }) } } } }],
    pods: [
      { ...runningPod("shop", "web-5d8f7c9b6d-a", { kind: "ReplicaSet", name: "web-5d8f7c9b6d" }), spec: { containers: [{ name: "app" }], volumes: [{ persistentVolumeClaim: { claimName: "web-data" } }] } },
      { ...runningPod("shop", "report-29001-x", { kind: "Job", name: "report-29001" }), metadata: { namespace: "shop", name: "report-29001-x", ownerReferences: [{ kind: "Job", name: "report-29001" }], creationTimestamp: "2026-10-01T01:00:00Z" } },
      { ...runningPod("shop", "report-29002-y", { kind: "Job", name: "report-29002" }), metadata: { namespace: "shop", name: "report-29002-y", ownerReferences: [{ kind: "Job", name: "report-29002" }], creationTimestamp: "2026-10-01T02:00:00Z" } },
    ],
    services: [{ metadata: { namespace: "shop", name: "web" }, spec: { selector: { app: "web" } } }],
    ingresses: [{ metadata: { namespace: "shop", name: "public" }, spec: { rules: [{ host: "shop.example.com", http: { paths: [{ backend: { service: { name: "web" } } }] } }] } }],
    horizontalPodAutoscalers: [
      { metadata: { namespace: "shop", name: "web" }, spec: { scaleTargetRef: { kind: "Deployment", name: "web" } } },
      { metadata: { namespace: "shop", name: "other" }, spec: { scaleTargetRef: { kind: "Deployment", name: "other" } } },
    ],
    podDisruptionBudgets: [{ metadata: { namespace: "shop", name: "web-pdb" }, spec: { selector: { matchLabels: { app: "web" } } } }],
  };
  const apps = buildApplications(input, Date.parse("2026-10-01T03:00:00Z"));
  const app = findApplication(apps, "shop", "web")!;

  it("has an address of its own, with the source when there is one", () => {
    expect(appHref(app)).toBe("/apps/shop/web");
    expect(appHref(findApplication(apps, "shop", "web", "helm")!)).toBe("/apps/shop/web?source=helm");
    expect(appHref({ namespace: "a b", name: "x/y" })).toBe("/apps/a%20b/x%2Fy");
  });

  it("is found by namespace, name and source; without a source, the one that has none", () => {
    expect(app.source).toBeUndefined();
    expect(findApplication(apps, "shop", "web", "helm")?.source?.kind).toBe("helm");
    expect(findApplication(apps, "shop", "web", "argocd")).toBeUndefined();
    expect(findApplication(apps, "other", "web")).toBeUndefined();
    const onlyHelm = buildApplications({ deployments: [helm] });
    expect(findApplication(onlyHelm, "shop", "web")?.source?.kind).toBe("helm");
  });

  it("knows its pods, ingresses and what else it uses", () => {
    expect(app.podNames).toEqual(["web-5d8f7c9b6d-a", "report-29001-x", "report-29002-y"]);
    expect(app.ingresses).toEqual(["public"]);
    expect(app.related).toEqual([
      { kind: "ConfigMap", name: "web-config" },
      { kind: "PersistentVolumeClaim", name: "web-data" },
      { kind: "HorizontalPodAutoscaler", name: "web" },
      { kind: "PodDisruptionBudget", name: "web-pdb" },
    ]);
    expect(app.label).toBe("app=web");
  });

  it("claims its own objects, its CronJob's Jobs and its ReplicaSets, and nothing else", () => {
    const includes = partOf(app);
    expect(includes({ kind: "Deployment", name: "web" })).toBe(true);
    expect(includes({ kind: "Pod", name: "web-5d8f7c9b6d-a" })).toBe(true);
    expect(includes({ kind: "Service", name: "web" })).toBe(true);
    expect(includes({ kind: "Ingress", name: "public" })).toBe(true);
    expect(includes({ kind: "ConfigMap", name: "web-config" })).toBe(true);
    expect(includes({ kind: "HorizontalPodAutoscaler", name: "web" })).toBe(true);
    expect(includes({ kind: "Job", name: "report-29003" })).toBe(true);
    expect(includes({ kind: "ReplicaSet", name: "web-6f7d8c9b5" })).toBe(true);
    expect(includes({ kind: "Deployment", name: "web-podinfo" })).toBe(false);
    expect(includes({ kind: "HorizontalPodAutoscaler", name: "other" })).toBe(false);
    expect(includes({ kind: "Pod", name: "x", owner: { kind: "Deployment", name: "web" } })).toBe(true);
    expect(includes({ kind: "HelmRelease", name: "web" })).toBe(false);
  });

  it("claims its Helm release's revisions when Helm installed it", () => {
    const fromHelm = findApplication(buildApplications({ deployments: [helm] }), "shop", "web", "helm")!;
    const includes = partOf(fromHelm);
    expect(includes({ kind: "HelmRelease", name: fromHelm.source!.name })).toBe(true);
    expect(includes({ kind: "HelmRelease", name: "other" })).toBe(false);
  });

  it("shows logs for its workloads, a CronJob by its latest Job, the troubled one first", () => {
    const targets = logTargets(app, input.pods);
    expect(targets).toEqual([{ kind: "Deployment", name: "web", namespace: "shop" }, { kind: "Job", name: "report-29002", namespace: "shop" }]);
    expect(mainLogTarget(app, targets, [])).toEqual({ kind: "Deployment", name: "web", namespace: "shop" });
    expect(mainLogTarget(app, targets, [{ kind: "Pod", name: "report-29002-y", owner: { kind: "Job", name: "report-29002" } }])).toEqual({ kind: "Job", name: "report-29002", namespace: "shop" });
  });
});

describe("an application in several namespaces", () => {
  const argo = (namespace: string, name: string) => deploy(namespace, name, { labels: { "argocd.argoproj.io/instance": "shop" } }, { app: name });
  const input = {
    deployments: [argo("shop-web", "web"), argo("shop-api", "api"), argo("shop-api", "worker"), deploy("blog", "web", { labels: { app: "web" } }, { app: "web" })],
    statefulSets: [{ metadata: { namespace: "shop-db", name: "db", labels: { "argocd.argoproj.io/instance": "shop" } }, spec: { replicas: 1, template: tpl({ app: "db" }) }, status: { readyReplicas: 1 } }],
    pods: [
      runningPod("shop-web", "web-5d8f7c9b6d-a", { kind: "ReplicaSet", name: "web-5d8f7c9b6d" }),
      crashingPod("shop-api", "api-6c7d8e9f0a-b", { kind: "ReplicaSet", name: "api-6c7d8e9f0a" }),
      runningPod("blog", "web-5d8f7c9b6d-a", { kind: "ReplicaSet", name: "web-5d8f7c9b6d" }),
    ],
    services: [{ metadata: { namespace: "shop-web", name: "web" }, spec: { selector: { app: "web" } } }],
    horizontalPodAutoscalers: [{ metadata: { namespace: "shop-api", name: "api" }, spec: { scaleTargetRef: { kind: "Deployment", name: "api" } } }],
  };
  const parts = buildApplications(input, Date.parse("2026-10-01T00:00:00Z"));
  const apps = groupAcrossNamespaces(parts);
  const shop = apps.find((a) => a.name === "shop")!;

  it("is one application, made of each namespace's part", () => {
    expect(parts.filter((a) => a.name === "shop")).toHaveLength(3);
    expect(apps.map((a) => a.key)).toEqual(["argocd/shop@argocd", "blog/web"]);
    expect(shop.namespaces).toEqual(["shop-api", "shop-db", "shop-web"]);
    expect(shop.namespace).toBe("shop-api");
    expect(shop.parts?.map((p) => p.namespace)).toEqual(shop.namespaces);
    expect(shop).toMatchObject({ pods: 2, readyPods: 1, restarts: 7, health: "error" });
    expect(shop.components.map((c) => c.name)).toEqual(["api", "worker", "db", "web"]);
    expect(shop.related).toEqual([{ kind: "HorizontalPodAutoscaler", name: "api", namespace: "shop-api" }]);
  });

  it("keeps an application found by its labels in its namespace", () => {
    const two = groupAcrossNamespaces(buildApplications({ deployments: [deploy("a", "web", { labels: { app: "web" } }, { app: "web" }), deploy("b", "web", { labels: { app: "web" } }, { app: "web" })] }));
    expect(two.map((a) => a.key)).toEqual(["a/web", "b/web"]);
    expect(two[0]!.parts).toBeUndefined();
  });

  it("opens with all its namespaces, and is found by any of them", () => {
    expect(appHref(shop)).toBe("/apps/shop-api/shop?source=argocd&in=shop-db,shop-web");
    expect(findApplication(apps, "shop-web", "shop", "argocd")).toBe(shop);
    expect(findApplication(apps, "blog", "shop", "argocd")).toBeUndefined();
  });

  it("claims objects by their namespace too", () => {
    const includes = partOf(shop);
    expect(includes({ kind: "Pod", name: "web-5d8f7c9b6d-a", namespace: "shop-web" })).toBe(true);
    // A pod by the same name in another namespace is someone else's.
    expect(includes({ kind: "Pod", name: "web-5d8f7c9b6d-a", namespace: "blog" })).toBe(false);
    expect(includes({ kind: "HorizontalPodAutoscaler", name: "api", namespace: "shop-api" })).toBe(true);
    expect(includes({ kind: "Deployment", name: "worker", namespace: "shop-web" })).toBe(false);
  });

  it("matches the server's problems in each of its namespaces", () => {
    const rows = [
      { kind: "Deployment", name: "api", namespace: "shop-api", summary: { tone: "error" } },
      { kind: "Deployment", name: "web", namespace: "blog", summary: { tone: "warn" } },
    ];
    const listed = withServerProblems(apps, rows);
    expect(listed.find((a) => a.name === "shop")!.serverProblems).toEqual([rows[0]]);
    expect(listed.find((a) => a.name === "web")!.serverProblems).toEqual([rows[1]]);
  });

  it("has logs for each part's workloads, in its own namespace", () => {
    const targets = logTargets(shop, input.pods);
    expect(targets.map((x) => `${x.namespace}/${x.kind}/${x.name}`)).toEqual(["shop-api/Deployment/api", "shop-api/Deployment/worker", "shop-db/StatefulSet/db", "shop-web/Deployment/web"]);
  });
});

describe("appVerdict", () => {
  const ok: Summary = { tone: "ok", state: "Running", ready: "1/1" };
  const crash: Summary = { tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop" };
  const deployment = (summary?: Summary) => ({ kind: "Deployment", summary });

  it("says it works when every pod is ready", () => {
    expect(appVerdict({ workloads: [deployment({ tone: "ok", state: "Available" })], pods: [{ summary: ok }, { summary: ok }], problems: [] })).toEqual({ code: "healthy", tone: "ok" });
  });

  it("says it's down when no pod is ready, and how many are when some are", () => {
    expect(appVerdict({ workloads: [deployment({ tone: "error", state: "Degraded" })], pods: [{ summary: crash }], problems: [crash] })).toEqual({ code: "down", tone: "error" });
    expect(appVerdict({ workloads: [deployment()], pods: [{ summary: ok }, { summary: crash }], problems: [crash] })).toEqual({ code: "degraded", tone: "error", ready: 1, total: 2 });
  });

  it("says something needs attention when the pods are fine but a problem isn't", () => {
    expect(appVerdict({ workloads: [deployment()], pods: [{ summary: ok }], problems: [{ tone: "error", state: "Degraded", problem: "HPAUnable" }] })).toEqual({ code: "problems", tone: "error" });
  });

  it("tells a rollout, a scale-down and a CronJob apart", () => {
    expect(appVerdict({ workloads: [deployment({ tone: "progress", state: "Progressing" })], pods: [{ summary: ok }], problems: [] }).code).toBe("updating");
    expect(appVerdict({ workloads: [deployment({ tone: "neutral", state: "ScaledDown" })], pods: [], problems: [] }).code).toBe("scaledDown");
    expect(appVerdict({ workloads: [{ kind: "CronJob" }], pods: [{ summary: { tone: "neutral", state: "Completed" } }], problems: [] }).code).toBe("scheduled");
    expect(appVerdict({ workloads: [{ kind: "CronJob", summary: { tone: "neutral", state: "Suspended" } }], pods: [], problems: [] }).code).toBe("suspended");
  });

  it("leaves pods that ended out of the ready count, as their controller has replaced them", () => {
    const evicted = { summary: { tone: "warn", state: "Evicted", problem: "Evicted" } as Summary, phase: "Failed" };
    const running = { summary: ok, phase: "Running" };
    expect(appVerdict({ workloads: [deployment({ tone: "ok", state: "Available" })], pods: [running, running, running, evicted, evicted], problems: [] }))
      .toEqual({ code: "problems", tone: "warn" });
    // Scaled to zero, with an evicted pod left over: not down.
    expect(appVerdict({ workloads: [deployment({ tone: "neutral", state: "ScaledDown" })], pods: [evicted], problems: [] }).code).not.toBe("down");
  });

  it("doesn't say no pods run while they load or when they couldn't be listed", () => {
    const fine = [deployment({ tone: "ok", state: "Available" })];
    expect(appVerdict({ workloads: fine, pods: [], problems: [], podsState: "loading" })).toEqual({ code: "podsLoading", tone: "neutral" });
    expect(appVerdict({ workloads: fine, pods: [], problems: [], podsState: "forbidden" })).toEqual({ code: "podsForbidden", tone: "neutral" });
    expect(appVerdict({ workloads: fine, pods: [], problems: [], podsState: "failed" })).toEqual({ code: "podsFailed", tone: "neutral" });
    // A problem the server found is still one, without the pods to count.
    expect(appVerdict({ workloads: [deployment({ tone: "error", state: "Degraded" })], pods: [], problems: [crash], podsState: "forbidden" })).toEqual({ code: "problems", tone: "error" });
  });
});
