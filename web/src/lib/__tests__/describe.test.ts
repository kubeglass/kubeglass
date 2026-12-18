// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { KubeEvent } from "@/types/cluster";

import { describeObject } from "../describe";

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

const pod = {
  kind: "Pod",
  metadata: { name: "web-1", namespace: "shop", labels: { app: "web" }, annotations: {}, creationTimestamp: ago(50), ownerReferences: [{ kind: "ReplicaSet", name: "web-7d9", controller: true }] },
  spec: {
    nodeName: "n1",
    serviceAccountName: "web",
    containers: [{
      name: "app", image: "web:2", ports: [{ containerPort: 8080, protocol: "TCP" }],
      resources: { limits: { memory: "512Mi" }, requests: { cpu: "100m" } },
      livenessProbe: { httpGet: { path: "/healthz", port: 8080 }, periodSeconds: 10 },
      env: [{ name: "MODE", value: "fast" }, { name: "PASSWORD", valueFrom: { secretKeyRef: { name: "db", key: "password" } } }],
      volumeMounts: [{ name: "config", mountPath: "/etc/web", readOnly: true }],
    }],
    volumes: [{ name: "config", configMap: { name: "web-config" } }, { name: "data", persistentVolumeClaim: { claimName: "web-data" } }],
    tolerations: [{ key: "node.kubernetes.io/not-ready", operator: "Exists", effect: "NoExecute", tolerationSeconds: 300 }],
  },
  status: {
    phase: "Running", podIP: "10.0.0.7", podIPs: [{ ip: "10.0.0.7" }, { ip: "fd00::7" }], hostIP: "192.168.1.2", qosClass: "Burstable",
    conditions: [{ type: "Ready", status: "False" }],
    containerStatuses: [{
      name: "app", ready: false, restartCount: 14,
      state: { waiting: { reason: "CrashLoopBackOff" } },
      lastState: { terminated: { reason: "Error", exitCode: 1, finishedAt: ago(2) } },
    }],
  },
};

const event = (over: Partial<KubeEvent>): KubeEvent => ({
  deduplicationKey: "k", type: "Warning", severity: "warning", reason: "BackOff", message: "Back-off restarting failed container", involvedObject: { kind: "Pod", name: "web-1" },
  firstSeen: ago(50), lastSeen: ago(2), count: 14, source: "kubelet", ...over,
});

describe("describeObject", () => {
  it("has the IPs, the container's state and last exit, QoS, tolerations, volumes and the events", () => {
    const text = describeObject(pod, [event({})]);
    expect(text).toMatch(/^Node:\s+n1\/192\.168\.1\.2$/m);
    expect(text).toMatch(/^IPs:\n {2}IP:\s+10\.0\.0\.7\n {2}IP:\s+fd00::7$/m);
    expect(text).toMatch(/^ {4}State:\s+Waiting\n {6}Reason:\s+CrashLoopBackOff$/m);
    expect(text).toMatch(/^ {4}Last State:\s+Terminated\n {6}Reason:\s+Error\n {6}Exit Code:\s+1$/m);
    expect(text).toMatch(/^ {4}Restart Count:\s+14$/m);
    expect(text).toMatch(/Liveness:\s+http-get http:\/\/:8080\/healthz/);
    expect(text).toMatch(/PASSWORD:\s+<set to the key 'password' in secret 'db'>/);
    expect(text).toMatch(/\/etc\/web from config \(ro\)/);
    expect(text).toMatch(/^ {4}Type:\s+ConfigMap \(a volume populated by a ConfigMap\)\n {4}Name:\s+web-config$/m);
    expect(text).toMatch(/ClaimName:\s+web-data/);
    expect(text).toMatch(/^QoS Class:\s+Burstable$/m);
    expect(text).toMatch(/^Tolerations:\s+node\.kubernetes\.io\/not-ready:NoExecute op=Exists for 300s$/m);
    expect(text).toMatch(/^Controlled By:\s+ReplicaSet\/web-7d9$/m);
    expect(text).toMatch(/^Events:\n {2}Type +Reason +Age +From +Message\n {2}-{4} +-{6} +-{3} +-{4} +-{7}\n {2}Warning +BackOff +2m(0s)? \(x14 over 50m\) +kubelet +Back-off restarting failed container$/m);
  });

  it("says <none> for no events once they have loaded, and leaves them out while they load", () => {
    expect(describeObject(pod, [])).toMatch(/^Events:\s+<none>$/m);
    expect(describeObject(pod)).not.toMatch(/^Events:/m);
  });

  it("describes a Deployment's replicas, strategy and pod template", () => {
    const text = describeObject({
      kind: "Deployment",
      metadata: { name: "web", namespace: "shop" },
      spec: { replicas: 3, selector: { matchLabels: { app: "web" } }, strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } }, template: { metadata: { labels: { app: "web" } }, spec: { containers: [{ name: "app", image: "web:2" }] } } },
      status: { replicas: 3, updatedReplicas: 3, availableReplicas: 2, unavailableReplicas: 1, conditions: [{ type: "Available", status: "False", reason: "MinimumReplicasUnavailable" }] },
    }, []);
    expect(text).toMatch(/^Selector:\s+app=web$/m);
    expect(text).toMatch(/^Replicas:\s+3 desired \| 3 updated \| 3 total \| 2 available \| 1 unavailable$/m);
    expect(text).toMatch(/^RollingUpdateStrategy:\s+0 max unavailable, 1 max surge$/m);
    expect(text).toMatch(/^Pod Template:\n {2}Labels:\s+app=web\n/m);
    expect(text).toMatch(/^ {4}app:\n {6}Image:\s+web:2$/m);
    expect(text).toMatch(/Available +False +MinimumReplicasUnavailable/);
  });

  it("gives a Secret's sizes, not its values", () => {
    const text = describeObject({ kind: "Secret", metadata: { name: "db" }, type: "Opaque", data: { user: "YWRtaW4=", password: "REDACTED" } });
    expect(text).toContain("user:  5 bytes");
    expect(text).toContain("password:  <hidden>");
  });

  it("counts a StatefulSet's Pods Status from the pods it controls, by phase, as kubectl does", () => {
    const sts = { kind: "StatefulSet", metadata: { name: "db", namespace: "shop", uid: "s1" }, spec: { replicas: 3, selector: { matchLabels: { app: "db" } } }, status: { replicas: 3, readyReplicas: 1 } };
    const pod = (name: string, phase: string, owner = "db") => ({ metadata: { name, ownerReferences: [{ kind: "StatefulSet", name: owner, uid: "s1", controller: true }] }, status: { phase } });
    // Running but not ready is still Running; another controller's pod with the same labels isn't counted.
    const text = describeObject(sts, [], [pod("db-0", "Running"), pod("db-1", "Running"), pod("db-2", "Pending"), pod("other-0", "Running", "other")]);
    expect(text).toMatch(/^Pods Status:\s+2 Running \/ 1 Waiting \/ 0 Succeeded \/ 0 Failed$/m);
    expect(describeObject(sts, [])).toMatch(/^Pods Status:\s+\(loading the pods\)$/m);
    expect(describeObject(sts, [], null)).toMatch(/^Pods Status:\s+\(couldn't list the pods\)$/m);
  });
});

// kubectl describe prints a binding's role and subjects, a role's rules and
// a slice's endpoints; the generic branch printed only spec and status,
// which these kinds don't have.
describe("describeObject of the RBAC kinds and EndpointSlices", () => {
  it("prints a RoleBinding's Role and Subjects as kubectl does", () => {
    const text = describeObject({
      apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding",
      metadata: { name: "viewer-view", namespace: "kg-apps" },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" },
      subjects: [{ kind: "ServiceAccount", name: "apps-viewer", namespace: "kg-apps" }, { kind: "User", name: "alice", apiGroup: "rbac.authorization.k8s.io" }],
    });
    expect(text).toContain([
      "Role:",
      "  Kind:  ClusterRole",
      "  Name:  view",
      "Subjects:",
      "  Kind            Name         Namespace",
      "  ----            ----         ---------",
      "  ServiceAccount  apps-viewer  kg-apps",
      "  User            alice",
    ].join("\n"));
  });

  it("prints a Role's rules as a PolicyRule table", () => {
    const text = describeObject({
      apiVersion: "rbac.authorization.k8s.io/v1", kind: "Role", metadata: { name: "reader", namespace: "shop" },
      rules: [{ apiGroups: ["", "apps"], resources: ["pods", "deployments"], verbs: ["get", "list"] }, { apiGroups: [""], resources: ["configmaps"], resourceNames: ["settings"], verbs: ["get"] }],
    });
    expect(text).toContain("PolicyRule:");
    expect(text).toMatch(/Resources\s+Non-Resource URLs\s+Resource Names\s+Verbs/);
    expect(text).toMatch(/deployments\.apps\s+\[\]\s+\[\]\s+\[get list\]/);
    expect(text).toMatch(/configmaps\s+\[\]\s+\[settings\]\s+\[get\]/);
  });

  // The table from kubectl 1.37's describer (BreakdownRule, CompactRules,
  // SortableRuleSlice and CombineResourceGroup) for these rules.
  it("prints a ClusterRole's rules as kubectl does: a row per resource, name, URL and verb, sorted", () => {
    const text = describeObject({
      apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", metadata: { name: "mixed" },
      rules: [
        { apiGroups: ["", "apps"], resources: ["pods", "deployments"], verbs: ["get", "list"] },
        { apiGroups: ["apps"], resources: ["deployments/scale"], verbs: ["update", "patch"] },
        { apiGroups: [""], resources: ["configmaps"], resourceNames: ["settings", "flags"], verbs: ["get"] },
        { apiGroups: [""], resources: ["pods"], verbs: ["watch"] },
        { apiGroups: ["*"], resources: ["*"], verbs: ["*"] },
        { nonResourceURLs: ["/healthz", "/metrics"], verbs: ["get", "head"] },
        { apiGroups: ["apps"], resources: ["statefulsets", "daemonsets/status"], resourceNames: ["db"], verbs: ["get", "delete"] },
      ],
    });
    expect(text).toContain([
      "PolicyRule:",
      "  Resources               Non-Resource URLs  Resource Names  Verbs",
      "  ---------               -----------------  --------------  -----",
      "  *.*                     []                 []              [*]",
      "  daemonsets.apps/status  []                 [db]            [get delete]",
      "  statefulsets.apps       []                 [db]            [get delete]",
      "  pods                    []                 []              [get list watch]",
      "  deployments             []                 []              [get list]",
      "  deployments.apps        []                 []              [get list]",
      "  pods.apps               []                 []              [get list]",
      "                          [/healthz]         []              [get]",
      "                          [/metrics]         []              [get]",
      "  configmaps              []                 [flags]         [get]",
      "  configmaps              []                 [settings]      [get]",
      "                          [/healthz]         []              [head]",
      "                          [/metrics]         []              [head]",
      "  deployments.apps/scale  []                 []              [update patch]",
    ].join("\n"));
  });

  it("prints an EndpointSlice's address type, ports and endpoints", () => {
    const text = describeObject({
      apiVersion: "discovery.k8s.io/v1", kind: "EndpointSlice", metadata: { name: "web-9jfpb", namespace: "shop" },
      addressType: "IPv4", ports: [{ name: "http", port: 80, protocol: "TCP" }],
      endpoints: [{ addresses: ["10.42.0.12"], conditions: { ready: true }, targetRef: { kind: "Pod", name: "web-1" }, nodeName: "colima" }],
    });
    expect(text).toContain("AddressType:        IPv4");
    expect(text).toMatch(/Ports:\n {2}Name\s+Port\s+Protocol\n {2}-+\s+-+\s+-+\n {2}http\s+80\s+TCP/);
    expect(text).toContain("  - Addresses:  10.42.0.12");
    expect(text).toContain("    TargetRef:  Pod/web-1");
  });

  it("prints the top-level fields of any other kind, not only its spec and status", () => {
    const text = describeObject({ apiVersion: "storage.k8s.io/v1", kind: "StorageClass", metadata: { name: "fast" }, provisioner: "rancher.io/local-path", reclaimPolicy: "Delete" });
    expect(text).toMatch(/Provisioner:\s+rancher.io\/local-path/);
    expect(text).toMatch(/ReclaimPolicy:\s+Delete/);
  });
});
