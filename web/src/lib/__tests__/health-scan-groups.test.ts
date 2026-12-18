// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { ScanFinding } from "@/hooks/observability/useHealthScan";

import { filterFindings, findingMessage, groupByRule, severityRank } from "../health-scan-groups";

function finding(rule: string, severity: ScanFinding["severity"], name: string, opts: Partial<ScanFinding> & { kind?: string; namespace?: string } = {}): ScanFinding {
  const { kind = "Pod", namespace = "shop", ...rest } = opts;
  return {
    rule,
    severity,
    category: "pods",
    message: `${kind} "${name}" broke ${rule}`,
    resource: { kind, name, namespace },
    remediation: `Fix ${rule}.`,
    ...rest,
  };
}

const configMaps = (n: number) => Array.from({ length: n }, (_, i) => finding("CFG-001", "info", `cm-${i}`, { kind: "ConfigMap", category: "config" }));

describe("findingMessage", () => {
  it("words a finding from its rule and values, in the UI language", () => {
    expect(findingMessage(finding("SEC-002", "critical", "debug", { params: { container: "busybox", pod: "debug" } }))).toBe('Container "busybox" in pod "debug" runs in privileged mode');
    expect(findingMessage(finding("WRK-001", "warning", "solo", { kind: "Deployment", params: { name: "solo", namespace: "shop", replicas: "1" } }))).toBe('Deployment "solo" in "shop" has only 1 replica, so it isn\'t highly available');
    expect(findingMessage(finding("STR-002", "warning", "old", { kind: "PersistentVolume", params: { name: "old", phase: "Released" } }))).toBe('PV "old" is Released');
    // A rule that names nothing needs no values.
    expect(findingMessage(finding("CLD-002", "warning", "app"))).toMatch(/^The pod uses cloud services with the default ServiceAccount/);
  });

  it("keeps the server's English for a rule it has no words for, or without the values", () => {
    expect(findingMessage(finding("NEW-001", "info", "x", { params: { name: "x" } }))).toBe('Pod "x" broke NEW-001');
    expect(findingMessage(finding("SEC-002", "critical", "debug"))).toBe('Pod "debug" broke SEC-002');
  });

  it("is what the rows say, and what the filter finds", () => {
    const f = finding("SEC-005", "warning", "net", { params: { pod: "net" }, message: "Pod \"net\" uses host networking" });
    expect(groupByRule([f])[0]!.objects[0]!.messages).toEqual(['Pod "net" uses host networking']);
    expect(filterFindings([f], { query: "host networking" })).toHaveLength(1);
  });
});

describe("groupByRule", () => {
  it("makes one row per rule with the number of objects it flagged", () => {
    const groups = groupByRule([...configMaps(132), finding("POD-001", "critical", "api-1")]);
    expect(groups.map((g) => [g.rule, g.objects.length])).toEqual([["POD-001", 1], ["CFG-001", 132]]);
    expect(groups[1]!.kinds).toEqual(["ConfigMap"]);
    expect(groups[1]!.category).toBe("config");
  });

  it("puts critical rules first, then warnings, then info, then the rules with the most objects", () => {
    const groups = groupByRule([
      ...configMaps(40),
      finding("SEC-001", "warning", "a"), finding("SEC-001", "warning", "b"), finding("SEC-001", "warning", "c"),
      finding("POD-003", "warning", "pending"),
      finding("WRK-002", "warning", "web", { kind: "Deployment" }), finding("WRK-002", "warning", "api", { kind: "Deployment" }),
      finding("POD-002", "critical", "crashy"),
      finding("POD-001", "critical", "crashy"),
      finding("SEC-003", "info", "a"),
    ]);
    expect(groups.map((g) => g.rule)).toEqual(["POD-001", "POD-002", "SEC-001", "WRK-002", "POD-003", "CFG-001", "SEC-003"]);
  });

  it("lists an object once when the rule flagged several of its containers", () => {
    const [group] = groupByRule([
      finding("POD-005", "warning", "web-1", { message: 'Container "app" in pod "web-1" has no readiness probe' }),
      finding("POD-005", "warning", "web-1", { message: 'Container "sidecar" in pod "web-1" has no readiness probe' }),
      finding("POD-005", "warning", "web-2"),
    ]);
    expect(group!.findings).toBe(3);
    expect(group!.objects).toHaveLength(2);
    expect(group!.objects[0]!.messages).toEqual([
      'Container "app" in pod "web-1" has no readiness probe',
      'Container "sidecar" in pod "web-1" has no readiness probe',
    ]);
  });

  it("takes the worst severity of a rule whose findings differ, and lists its worst objects first", () => {
    const [group] = groupByRule([
      finding("STR-001", "warning", "data-a", { kind: "PersistentVolumeClaim" }),
      finding("STR-001", "critical", "data-b", { kind: "PersistentVolumeClaim" }),
    ]);
    expect(group!.severity).toBe("critical");
    expect(group!.mixedSeverity).toBe(true);
    expect(group!.objects.map((o) => o.resource.name)).toEqual(["data-b", "data-a"]);
  });

  it("sorts objects by namespace and name, numbers in order", () => {
    const [group] = groupByRule([
      finding("CFG-001", "info", "cm-10", { namespace: "b" }),
      finding("CFG-001", "info", "cm-2", { namespace: "b" }),
      finding("CFG-001", "info", "cm-1", { namespace: "a" }),
    ]);
    expect(group!.objects.map((o) => `${o.resource.namespace}/${o.resource.name}`)).toEqual(["a/cm-1", "b/cm-2", "b/cm-10"]);
  });

  it("says the remediation once when every object shares it", () => {
    const [group] = groupByRule(configMaps(3));
    expect(group!.remediation).toBe("Fix CFG-001.");
    expect(group!.objects.every((o) => o.remediation === undefined)).toBe(true);
  });

  it("keeps the shared advice for the rule and each object's command with the object", () => {
    const [group] = groupByRule([
      finding("POD-003", "warning", "a", { remediation: "Check events for scheduling issues: kubectl describe pod a -n shop" }),
      finding("POD-003", "warning", "b", { remediation: "Check events for scheduling issues: kubectl describe pod b -n shop" }),
    ]);
    expect(group!.remediation).toBe("Check events for scheduling issues.");
    expect(group!.objects.map((o) => o.remediation)).toEqual(["kubectl describe pod a -n shop", "kubectl describe pod b -n shop"]);
  });

  it("gives each object its own remediation when they share nothing", () => {
    const [group] = groupByRule([
      finding("CLD-003", "info", "a", { remediation: "Migrate to eks.amazonaws.com/role-arn." }),
      finding("CLD-003", "info", "b", { remediation: "Migrate to iam.gke.io/gcp-service-account." }),
    ]);
    expect(group!.remediation).toBeUndefined();
    expect(group!.objects.map((o) => o.remediation)).toEqual(["Migrate to eks.amazonaws.com/role-arn.", "Migrate to iam.gke.io/gcp-service-account."]);
  });

  it("returns nothing for no findings", () => {
    expect(groupByRule([])).toEqual([]);
  });
});

describe("filterFindings", () => {
  const all = [
    finding("POD-001", "critical", "crashy"),
    finding("SEC-001", "warning", "web", { category: "security", namespace: "payments" }),
    ...configMaps(2),
  ];
  const titles: Record<string, string> = { "POD-001": "Container restarted 5 times or more", "SEC-001": "Container may run as root", "CFG-001": "ConfigMap may be unused" };
  const titleOf = (rule: string) => titles[rule] ?? rule;
  const rules = (f: ScanFinding[]) => f.map((x) => `${x.rule}:${x.resource.name}`);

  it("passes everything for 'all' and an empty query", () => {
    expect(filterFindings(all, { severity: "all", category: "all", query: "" })).toHaveLength(4);
  });

  it("filters by severity and category", () => {
    expect(rules(filterFindings(all, { severity: "warning" }))).toEqual(["SEC-001:web"]);
    expect(rules(filterFindings(all, { category: "config" }))).toEqual(["CFG-001:cm-0", "CFG-001:cm-1"]);
    expect(filterFindings(all, { severity: "critical", category: "config" })).toEqual([]);
  });

  it("matches the query against the rule, its title, the message and the object", () => {
    expect(rules(filterFindings(all, { query: "sec-001" }))).toEqual(["SEC-001:web"]);
    expect(rules(filterFindings(all, { query: "run as ROOT", titleOf }))).toEqual(["SEC-001:web"]);
    expect(rules(filterFindings(all, { query: "cm-1" }))).toEqual(["CFG-001:cm-1"]);
    expect(rules(filterFindings(all, { query: "payments" }))).toEqual(["SEC-001:web"]);
    expect(rules(filterFindings(all, { query: "configmap", titleOf }))).toEqual(["CFG-001:cm-0", "CFG-001:cm-1"]);
    expect(filterFindings(all, { query: "nothing like this" })).toEqual([]);
  });
});

describe("severityRank", () => {
  it("ranks critical before warning before info before anything else", () => {
    expect(["info", "bogus", "critical", "warning"].sort((a, b) => severityRank(a) - severityRank(b))).toEqual(["critical", "warning", "info", "bogus"]);
  });
});
