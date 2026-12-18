// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { DEMO_PODS } from "../top-resources";
import { demoVulnerabilitiesFor } from "../vulnerabilities";

describe("demo vulnerabilities", () => {
  it("counts what the filters leave, as the server does", () => {
    const all = demoVulnerabilitiesFor("");
    const critical = demoVulnerabilitiesFor("severity=CRITICAL");

    expect(critical.vulnerabilities.every((v) => v.severity === "CRITICAL")).toBe(true);
    expect(critical.summary.total).toBe(critical.vulnerabilities.length);
    expect(critical.summary.uniqueCVEs).toBe(new Set(critical.vulnerabilities.map((v) => v.vulnerabilityID)).size);
    expect(critical.summary.uniqueCVEs).toBeLessThan(all.summary.uniqueCVEs);
    expect(critical.summary.uniqueImages).toBe(new Set(critical.vulnerabilities.map((v) => v.image)).size);
    // Reports are counted whatever the filters.
    expect(critical.summary.reportCount).toBe(all.summary.reportCount);

    const fixable = demoVulnerabilitiesFor("fixable=true");
    expect(fixable.vulnerabilities.every((v) => v.fixedVersion)).toBe(true);
    expect(fixable.summary.fixable).toBe(fixable.summary.total);
  });

  it("searches as the server does, after the counts", () => {
    const all = demoVulnerabilitiesFor("");
    const curl = demoVulnerabilitiesFor("q=curl+production");
    expect(curl.vulnerabilities.length).toBeGreaterThan(0);
    expect(curl.vulnerabilities.every((v) => v.resource === "curl" && v.namespace === "production")).toBe(true);
    expect(curl.matched).toBe(curl.vulnerabilities.length);
    expect(curl.summary).toEqual(all.summary);
    expect(all.matched).toBe(all.summary.total);
  });

  // A scan reads what the cluster runs: each finding is of an image a pod in
  // its namespace runs, and a finding in the image's own program is at the
  // version the image's tag names.
  it("finds what the demo's pods run, at the versions their tags name", () => {
    const { vulnerabilities } = demoVulnerabilitiesFor("");
    const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const program: Record<string, string> = {
      "k8s.io/ingress-nginx": "registry.k8s.io/ingress-nginx/controller",
      "github.com/coredns/coredns": "registry.k8s.io/coredns/coredns",
      redis: "redis",
      grafana: "grafana/grafana",
      postgresql: "postgres",
      libpq: "postgres",
    };
    const versions = new Map<string, string>();
    for (const v of vulnerabilities) {
      expect(DEMO_PODS.some((p) => p.namespace === v.namespace && p.image === v.image), `${v.vulnerabilityID}: ${v.image} in ${v.namespace}`).toBe(true);
      const repository = program[v.resource];
      if (repository) expect(v.image, v.vulnerabilityID).toMatch(new RegExp(`^${literal(repository)}:v?${literal(v.installedVersion)}(-|$)`));
      // One package in one image is at one version, whichever finding names it.
      const key = `${v.image} ${v.resource}`;
      expect(v.installedVersion, `${v.vulnerabilityID}: ${key}`).toBe(versions.get(key) ?? v.installedVersion);
      versions.set(key, v.installedVersion);
    }
    expect(new Set(vulnerabilities.map((v) => `${v.reportName} ${v.vulnerabilityID} ${v.resource}`)).size).toBe(vulnerabilities.length);
  });
});
