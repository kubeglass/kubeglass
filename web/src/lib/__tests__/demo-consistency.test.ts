// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The demo's sample data agrees with itself, as a real cluster's does:
 * namespaces and nodes are older than what runs in and on them, a pod is no
 * older than the rollout or restart that made it, an event last happened
 * within the API server's hour and not before its object was made, a
 * CronJob's Job is named for its scheduled time, the audit log agrees with
 * the objects it changed, and the upgrade check agrees with the cluster's
 * version.
 */
import { afterAll, describe, expect, it } from "vitest";

import type { ChangeEntry } from "@/hooks/observability/useChanges";

// The server's module versions, which decide what its upgrade check knows.
import goMod from "../../../../go.mod?raw";
import { getDemoResponse } from "../demo-data";
import { demoAuditEventsFor } from "../demo-data/audit";
import { DEMO_PRIMARY, switchDemoContext } from "../demo-data/connect";

interface Obj {
  metadata: {
    name: string; namespace?: string; creationTimestamp: string;
    labels?: Record<string, string>; annotations?: Record<string, string>; ownerReferences?: { kind: string; name: string }[];
  };
  spec?: { nodeName?: string; replicas?: number; schedule?: string };
  status?: { lastScheduleTime?: string; active?: { name: string }[]; nodeInfo?: { kubeletVersion: string } };
}

const list = (path: string) => getDemoResponse<{ data: Obj[] }>(path).data;
const made = (o: Obj) => Date.parse(o.metadata.creationTimestamp);
const named = (o: Obj) => `${o.metadata.namespace ?? ""}/${o.metadata.name}`;
const HOUR = 3_600_000;

afterAll(() => switchDemoContext(DEMO_PRIMARY));

describe("the demo cluster's ages", () => {
  const pods = list("/api/v1/pods");

  it("has each namespace older than everything in it", () => {
    const namespaces = new Map(list("/api/v1/namespaces").map((n) => [n.metadata.name, made(n)]));
    const resources = ["pods", "deployments", "replicasets", "statefulsets", "daemonsets", "jobs", "cronjobs", "serviceaccounts", "leases", "services", "configmaps", "secrets", "persistentvolumeclaims", "ingresses"];
    let checked = 0;
    for (const resource of resources) {
      for (const o of list(`/api/v1/${resource}`)) {
        const ns = namespaces.get(o.metadata.namespace!);
        expect(ns, `${resource} ${named(o)}'s namespace`).toBeDefined();
        // A namespace's default ServiceAccount is made with it.
        expect(made(o), `${resource} ${named(o)}`).toBeGreaterThanOrEqual(ns!);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("has each node older than the pods on it", () => {
    const nodes = new Map(list("/api/v1/nodes").map((n) => [n.metadata.name, made(n)]));
    for (const pod of pods.filter((p) => p.spec?.nodeName)) {
      expect(made(pod), `${named(pod)} on ${pod.spec!.nodeName}`).toBeGreaterThan(nodes.get(pod.spec!.nodeName!)!);
    }
  });

  it("has each workload older than its ReplicaSets and pods, and each pod no older than the ReplicaSet that made it", () => {
    const deployments = list("/api/v1/deployments");
    const replicaSets = list("/api/v1/replicasets");
    for (const rs of replicaSets) {
      const owner = deployments.find((d) => d.metadata.namespace === rs.metadata.namespace && d.metadata.name === rs.metadata.ownerReferences?.[0]?.name);
      expect(owner, named(rs)).toBeDefined();
      expect(made(rs), named(rs)).toBeGreaterThanOrEqual(made(owner!));
      const own = pods.filter((p) => p.metadata.namespace === rs.metadata.namespace && p.metadata.name.startsWith(`${rs.metadata.name}-`) && p.metadata.name.split("-").length === rs.metadata.name.split("-").length + 1);
      // Only the current ReplicaSet has pods.
      if ((rs.spec?.replicas ?? 0) === 0) expect(own.map(named), named(rs)).toEqual([]);
      for (const p of own) expect(made(p), named(p)).toBeGreaterThanOrEqual(made(rs));
    }
    for (const resource of ["statefulsets", "daemonsets", "jobs"]) {
      for (const set of list(`/api/v1/${resource}`)) {
        const own = pods.filter((p) => p.metadata.namespace === set.metadata.namespace && new RegExp(`^${set.metadata.name}-[a-z0-9]+$`).test(p.metadata.name));
        // A finished Job's pod may be gone.
        if (resource !== "jobs") expect(own.length, `${resource} ${named(set)}'s pods`).toBeGreaterThan(0);
        for (const p of own) expect(made(p), named(p)).toBeGreaterThanOrEqual(made(set));
      }
    }
  });

  it("names its generated pods from the letters and digits Kubernetes uses", () => {
    // Named by tests and the Terminal's canned output, so kept as they are.
    const kept = new Set(["user-service-5d4f7b8c9-abc12", "notification-svc-8f7e6d5c4-kl012"]);
    const owners = [...list("/api/v1/replicasets"), ...list("/api/v1/daemonsets"), ...list("/api/v1/jobs")];
    let checked = 0;
    for (const p of pods) {
      const owner = owners.find((o) => o.metadata.namespace === p.metadata.namespace && p.metadata.name.startsWith(`${o.metadata.name}-`)
        && p.metadata.name.split("-").length === o.metadata.name.split("-").length + 1);
      if (!owner || kept.has(p.metadata.name)) continue;
      expect(p.metadata.name.slice(owner.metadata.name.length + 1), named(p)).toMatch(/^[bcdfghjklmnpqrstvwxz2456789]{5}$/);
      checked++;
    }
    expect(checked).toBeGreaterThan(20);
  });
});

describe("the demo's changes and its pods", () => {
  const pods = list("/api/v1/pods");
  const podsOf = (namespace: string, deployment: string) => pods.filter((p) => p.metadata.namespace === namespace && new RegExp(`^${deployment}-[a-z0-9]{9,10}-[a-z0-9]{5}$`).test(p.metadata.name));

  it("has no pod of a Deployment older than its latest rollout in the change history", () => {
    const changes = getDemoResponse<{ data: { changes: ChangeEntry[] } }>("/api/v1/changes?automatic=true").data.changes;
    let checked = 0;
    for (const d of list("/api/v1/deployments")) {
      const revision = Number(d.metadata.annotations?.["deployment.kubernetes.io/revision"]);
      const rollout = changes.find((c) => c.kind === "Deployment" && c.namespace === d.metadata.namespace && c.name === d.metadata.name && c.revision === revision);
      if (!rollout) continue;
      for (const p of podsOf(d.metadata.namespace!, d.metadata.name)) expect(made(p), `${named(p)} against revision ${revision}`).toBeGreaterThanOrEqual(Date.parse(rollout.time) - 1000);
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(4);
  });

  it("has the change history end where the cluster is: what it last created or changed is there, what it deleted is gone", () => {
    const changes = getDemoResponse<{ data: { changes: ChangeEntry[] } }>("/api/v1/changes?automatic=true").data.changes;
    const lists: Record<string, string> = {
      ConfigMap: "/api/v1/configmaps", CronJob: "/api/v1/cronjobs", DaemonSet: "/api/v1/daemonsets", Deployment: "/api/v1/deployments",
      Ingress: "/api/v1/ingresses", Job: "/api/v1/jobs", Secret: "/api/v1/secrets", Service: "/api/v1/services", StatefulSet: "/api/v1/statefulsets",
    };
    const last = new Map<string, ChangeEntry>();
    for (const c of changes) {
      const key = `${c.kind}/${c.namespace ?? ""}/${c.name}`;
      const seen = last.get(key);
      if (!seen || Date.parse(c.time) > Date.parse(seen.time)) last.set(key, c);
    }
    let checked = 0;
    for (const c of last.values()) {
      // Helm releases and the like are lists of their own, not objects.
      const path = lists[c.kind];
      if (!path) continue;
      const now = list(path).find((o) => o.metadata.name === c.name && (o.metadata.namespace ?? "") === (c.namespace ?? ""));
      const what = `${c.kind} ${c.namespace}/${c.name}, ${c.action}`;
      if (c.action === "deleted") {
        expect(now, what).toBeUndefined();
      } else {
        expect(now, what).toBeDefined();
        if (c.action === "created") expect(Math.abs(made(now!) - Date.parse(c.time)), what).toBeLessThan(60_000);
        // A ConfigMap's last edit is in its data.
        for (const f of c.fields ?? []) {
          const key = /^data\.(.+)$/.exec(f.path)?.[1];
          if (c.kind === "ConfigMap" && key && f.new !== undefined) expect((now as Obj & { data?: Record<string, string> }).data?.[key], `${what} ${f.path}`).toBe(f.new);
        }
      }
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(8);
  });

  it("has the audit log agree with the objects it changed, on each cluster", () => {
    const log = demoAuditEventsFor("limit=500").events;
    for (const context of [...new Set(log.map((e) => e.Context).filter(Boolean))]) {
      switchDemoContext(context);
      const live = list("/api/v1/pods");
      for (const e of log.filter((x) => x.Context === context)) {
        const at = Date.parse(e.timestamp);
        const what = `${e.Action} ${e.Resource} ${e.Namespace}/${e.Name} on ${context}`;
        if (e.Resource === "deployments" && (e.Action === "restart" || (e.Action === "update" && e.Details?.image))) {
          // A restart or a new image replaces every pod.
          const own = live.filter((p) => p.metadata.namespace === e.Namespace && new RegExp(`^${e.Name}-[a-z0-9]{9,10}-[a-z0-9]{5}$`).test(p.metadata.name));
          for (const p of own) expect(made(p), `${named(p)} after ${what}`).toBeGreaterThanOrEqual(at);
          if (e.Details?.image) for (const p of own) expect(JSON.stringify(p), what).toContain(e.Details.image);
        }
        if (e.Resource === "pods" && e.Action === "delete") {
          const still = live.find((p) => p.metadata.namespace === e.Namespace && p.metadata.name === e.Name);
          if (still) expect(made(still), `${what}: a pod of that name made since`).toBeGreaterThan(at);
        }
        if (e.Resource === "pods" && e.Action === "create") {
          const pod = live.find((p) => p.metadata.namespace === e.Namespace && p.metadata.name === e.Name);
          if (pod) expect(Math.abs(made(pod) - at), what).toBeLessThan(60_000);
        }
      }
    }
    switchDemoContext(DEMO_PRIMARY);
  });

  it("fires a pod's alert only after the pod was made", () => {
    const alerts = getDemoResponse<{ data: { name: string; pod?: string; namespace: string; firingSince: string }[] }>("/api/v1/metrics/alerts").data;
    for (const a of alerts.filter((x) => x.pod)) {
      const pod = pods.find((p) => p.metadata.namespace === a.namespace && p.metadata.name === a.pod);
      expect(pod, a.name).toBeDefined();
      expect(Date.parse(a.firingSince), `${a.name} on ${a.pod}`).toBeGreaterThan(made(pod!));
    }
  });
});

describe("the demo's events", () => {
  interface Event { reason: string; involvedObject: { kind: string; name: string; namespace?: string }; firstSeen: string; lastSeen: string; count: number }
  const events = getDemoResponse<{ data: Event[] }>("/api/v1/events").data;
  const lists: Record<string, Obj[]> = {
    Pod: list("/api/v1/pods"), Node: list("/api/v1/nodes"), Deployment: list("/api/v1/deployments"),
    Job: list("/api/v1/jobs"), Lease: list("/api/v1/leases"), Endpoints: list("/api/v1/endpoints"),
  };

  it("each last happened within the hour the API server keeps them, after the object was made", () => {
    expect(events.length).toBeGreaterThan(10);
    let checked = 0;
    for (const ev of events) {
      const what = `${ev.reason} on ${ev.involvedObject.kind}/${ev.involvedObject.name}`;
      const first = Date.parse(ev.firstSeen);
      const last = Date.parse(ev.lastSeen);
      expect(Date.now() - last, what).toBeLessThan(HOUR);
      expect(first, what).toBeLessThanOrEqual(last);
      // One that happened once was first and last seen then.
      expect(ev.count > 1, what).toBe(first < last);
      const obj = lists[ev.involvedObject.kind]?.find((o) => o.metadata.name === ev.involvedObject.name && (o.metadata.namespace ?? "") === (ev.involvedObject.namespace ?? ""));
      if (!lists[ev.involvedObject.kind]) continue;
      expect(obj, what).toBeDefined();
      expect(first, what).toBeGreaterThanOrEqual(made(obj!));
      checked++;
    }
    expect(checked).toBeGreaterThan(10);
  });

  it("put the scheduler's leader election when its Lease was taken", () => {
    const ev = events.find((e) => e.reason === "LeaderElection")!;
    const lease = getDemoResponse<{ data: { spec: { acquireTime: string } } }>("/api/v1/namespaces/kube-system/leases/kube-scheduler?group=coordination.k8s.io").data;
    expect(lease.spec.acquireTime).toBe(ev.firstSeen);
  });
});

describe("the demo's CronJobs", () => {
  // Read straight from the schedules, in UTC, apart from the demo's own cron code.
  const fires: Record<string, { at: (d: Date) => boolean; every: number }> = {
    "daily-backup": { at: (d) => d.getUTCHours() === 2 && d.getUTCMinutes() === 0, every: 24 * HOUR },
    "hourly-health-check": { at: (d) => d.getUTCMinutes() === 0, every: HOUR },
    "weekly-report": { at: (d) => d.getUTCDay() === 1 && d.getUTCHours() === 9 && d.getUTCMinutes() === 0, every: 7 * 24 * HOUR },
  };

  it("last ran when the schedule last fired, and named their Jobs for that time", () => {
    const cronJobs = list("/api/v1/cronjobs");
    const jobs = list("/api/v1/jobs");
    expect(cronJobs.map((c) => c.metadata.name).sort()).toEqual(Object.keys(fires));
    for (const c of cronJobs) {
      const { at, every } = fires[c.metadata.name]!;
      const scheduled = Date.parse(c.status!.lastScheduleTime!);
      expect(at(new Date(scheduled)), `${c.metadata.name} at ${c.status!.lastScheduleTime}`).toBe(true);
      expect(scheduled % 60_000).toBe(0);
      // The latest time it fired: the next one is still to come, or a few minutes old while its run goes on.
      expect(Date.now() - scheduled, c.metadata.name).toBeLessThan(every + 10 * 60_000);
      const own = jobs.filter((j) => j.metadata.ownerReferences?.some((o) => o.kind === "CronJob" && o.name === c.metadata.name));
      for (const j of own) {
        expect(j.metadata.name).toMatch(new RegExp(`^${c.metadata.name}-\\d+$`));
        expect(made(j), named(j)).toBe(Number(j.metadata.name.slice(c.metadata.name.length + 1)) * 60_000);
      }
      const latest = own.find((j) => made(j) === scheduled);
      // The hourly check's Jobs are gone a minute after they end.
      if (c.metadata.name !== "hourly-health-check") expect(latest, `${c.metadata.name}'s latest Job`).toBeDefined();
      for (const a of c.status!.active ?? []) expect(own.map((j) => j.metadata.name)).toContain(a.name);
    }
  });
});

describe("the demo's versions", () => {
  const minor = (v: string) => Number(/^v?1\.(\d+)/.exec(v)![1]);

  it("has the upgrade check read the cluster's version, the next minor as its target, and APIs the cluster serves", () => {
    const info = getDemoResponse<{ data: { kubernetesVersion: string; gitVersion: string } }>("/api/v1/cluster/info").data;
    const report = getDemoResponse<{ data: {
      controlPlaneVersion: string; latestStable: string; targetVersion: string;
      nodes: { kubeletVersion: string }[];
      deprecatedApis: { group: string; version: string; removedIn: string; removedByTarget: boolean; requested: boolean }[];
      checks: { id: string; status: string; detailParts?: { code: string }[] }[];
    } }>("/api/v1/upgrade/readiness").data;
    const kubelets = list("/api/v1/nodes").map((n) => n.status!.nodeInfo!.kubeletVersion);
    expect(info.gitVersion.startsWith(info.kubernetesVersion)).toBe(true);
    expect(report.controlPlaneVersion).toBe(info.kubernetesVersion);
    expect(new Set([...kubelets, ...report.nodes.map((n) => n.kubeletVersion)])).toEqual(new Set([info.kubernetesVersion]));
    const cp = minor(report.controlPlaneVersion);
    expect(report.targetVersion).toBe(`1.${cp + 1}`);
    expect(minor(report.latestStable)).toBeGreaterThan(cp);
    // The newest release the server knows is its k8s.io/api module's minor
    // (internal/api/upgrade_handlers.go latestKnownMinor), so the demo can't
    // name one the app itself wouldn't.
    const api = /^\s*k8s\.io\/api v0\.(\d+)\./m.exec(goMod);
    expect(api, "k8s.io/api in go.mod").not.toBeNull();
    expect(report.latestStable).toBe(`1.${api![1]}`);
    const check = (id: string) => report.checks.find((c) => c.id === id)!;
    expect(check("cp-version").detailParts?.[0]?.code).toBe(minor(report.latestStable) - cp <= 2 ? "cp-behind" : "cp-far-behind");

    const groups = getDemoResponse<{ data: { name: string; versions: string[] }[] }>("/api/v1/schema/api-groups").data;
    for (const api of report.deprecatedApis) {
      expect(groups.find((g) => g.name === api.group)?.versions, `${api.group}/${api.version}`).toContain(api.version);
      expect(api.removedByTarget).toBe(minor(api.removedIn) <= cp + 1);
    }
    const removed = report.deprecatedApis.filter((a) => a.removedByTarget);
    const code = removed.some((a) => a.requested) ? "apis-removed-in-use" : report.deprecatedApis.some((a) => !a.removedByTarget && a.requested) ? "apis-in-use" : removed.length > 0 ? "apis-removed-unused" : "apis-none";
    expect(check("deprecated-apis").detailParts?.[0]?.code).toBe(code);
  });

  it("has the fleet list the clusters at the versions they report", () => {
    const fleet = getDemoResponse<{ data: { clusters: { context: string; version?: string }[] } }>("/api/v1/fleet/health").data.clusters;
    const info = getDemoResponse<{ data: { gitVersion: string } }>("/api/v1/cluster/info").data;
    expect(fleet.find((c) => c.context === DEMO_PRIMARY)?.version).toBe(info.gitVersion);
  });

  it("has a chart's Argo CD application at the version Helm has installed in its namespace", () => {
    const apps = getDemoResponse<{ data: { name: string; chart?: string; revision: string; destNamespace: string; sources?: { chart?: string; revision: string }[] }[] }>("/api/v1/gitops/providers/apps").data;
    const releases = getDemoResponse<{ data: { namespace: string; chart: string }[] }>("/api/v1/helm/releases").data;
    let checked = 0;
    for (const app of apps) {
      for (const { chart, revision } of [app, ...(app.sources ?? [])]) {
        if (!chart) continue;
        const installed = releases.filter((r) => r.namespace === app.destNamespace && r.chart.replace(/-\d+\.\d+\.\d+$/, "") === chart);
        for (const r of installed) expect(r.chart, `${app.name}'s ${chart}`).toBe(`${chart}-${revision}`);
        checked += installed.length;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(1);
  });

  it("dates the chart versions the installed releases came from before those releases", () => {
    const releases = getDemoResponse<{ data: { name: string; chart: string; updated: string }[] }>("/api/v1/helm/releases").data;
    for (const [repoURL, chart] of [["https://charts.jetstack.io", "cert-manager"], ["https://kubernetes.github.io/ingress-nginx", "ingress-nginx"]] as const) {
      const release = releases.find((r) => r.name === chart)!;
      const installed = release.chart.slice(chart.length + 1).replace(/^v/, "");
      const versions = getDemoResponse<{ data: { version: string; created?: string }[] }>(`/api/v1/helm/charts/versions?repoURL=${encodeURIComponent(repoURL)}&chart=${chart}`).data;
      const from = versions.find((v) => v.version.replace(/^v/, "") === installed);
      expect(from, `${chart} ${installed}`).toBeDefined();
      expect(Date.parse(from!.created!), `${chart} ${installed}`).toBeLessThan(Date.parse(release.updated));
      for (const v of versions.filter((x) => x.created)) expect(Date.parse(v.created!)).toBeLessThan(Date.now());
      // Dated from now, as a live repository's are: the newest came out in the last few weeks.
      const newest = Math.max(...versions.filter((x) => x.created).map((x) => Date.parse(x.created!)));
      expect(Date.now() - newest, `${chart}'s newest version`).toBeLessThan(45 * 24 * HOUR);
    }
  });
});
