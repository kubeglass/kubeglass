// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it } from "vitest";

import { type ChartLatest, chartRefs, compareVersions, guessChartRepo, isPrerelease, releaseUpdate, rememberChartRepo, splitChart } from "../helm-repos";

describe("splitChart", () => {
  it("splits at the version, which may have hyphens of its own", () => {
    expect(splitChart("kube-prometheus-stack-45.7.1")).toEqual({ name: "kube-prometheus-stack", version: "45.7.1" });
    expect(splitChart("podinfo-6.7.0-rc.1")).toEqual({ name: "podinfo", version: "6.7.0-rc.1" });
    expect(splitChart("cert-manager-v1.15.0")).toEqual({ name: "cert-manager", version: "v1.15.0" });
    expect(splitChart("app-1.0.0-1")).toEqual({ name: "app", version: "1.0.0-1" });
    expect(splitChart("k8s-app-2.1.0+build.7")).toEqual({ name: "k8s-app", version: "2.1.0+build.7" });
    expect(splitChart("chart-2fa-1.0.0")).toEqual({ name: "chart-2fa", version: "1.0.0" });
  });

  it("keeps a name without a version whole", () => {
    expect(splitChart("my-chart")).toEqual({ name: "my-chart", version: "" });
  });
});

describe("guessChartRepo", () => {
  it("knows where well-known charts come from, and nothing else", () => {
    expect(guessChartRepo("cert-manager")).toBe("https://charts.jetstack.io");
    expect(guessChartRepo("podinfo")).toBe("");
  });
});

describe("compareVersions", () => {
  it("orders SemVer versions, a leading v allowed", () => {
    expect(compareVersions("6.15.0", "6.7.0")).toBeGreaterThan(0);
    expect(compareVersions("v1.16.3", "1.16.3")).toBe(0);
    expect(compareVersions("1.2", "1.2.1")).toBeLessThan(0);
  });

  it("puts a release after its pre-releases, and orders pre-releases", () => {
    expect(compareVersions("2.0.0", "2.0.0-rc.1")).toBeGreaterThan(0);
    expect(compareVersions("2.0.0-rc.2", "2.0.0-rc.10")).toBeLessThan(0);
    expect(compareVersions("2.0.0-alpha", "2.0.0-alpha.1")).toBeLessThan(0);
    expect(compareVersions("2.0.0-beta", "2.0.0-alpha.9")).toBeGreaterThan(0);
  });

  it("calls versions that don't parse equal", () => {
    expect(compareVersions("latest", "1.0.0")).toBe(0);
  });
});

describe("isPrerelease", () => {
  it("is true only with a pre-release part", () => {
    expect(isPrerelease("1.0.0-rc.1")).toBe(true);
    expect(isPrerelease("v2.0.0-beta")).toBe(true);
    expect(isPrerelease("1.0.0")).toBe(false);
    expect(isPrerelease("1.0.0+build-7")).toBe(false);
  });
});

describe("releaseUpdate", () => {
  const web = { namespace: "shop", name: "web", chart: "podinfo-6.7.0" };
  const latest = (repo: string, l: string, hasVersion: boolean, extra: Partial<ChartLatest> = {}): ChartLatest => ({
    chart: "podinfo", version: "6.7.0", repo, repoURL: `https://${repo}.example.com`, latest: l, hasVersion, ...extra,
  });
  beforeEach(() => localStorage.clear());

  it("offers the newer version from the repository that has the installed one", () => {
    const u = releaseUpdate(web, [latest("mirror", "6.20.0", false), latest("podinfo", "6.15.0", true, { latestAppVersion: "6.15.0", indexUpdated: "2026-10-01T00:00:00Z" })]);
    expect(u).toEqual({ current: "6.7.0", version: "6.15.0", appVersion: "6.15.0", repo: "podinfo", repoURL: "https://podinfo.example.com", indexUpdated: "2026-10-01T00:00:00Z" });
  });

  it("prefers the repository last used for the release", () => {
    rememberChartRepo(web, "podinfo", "https://mirror.example.com/");
    expect(releaseUpdate(web, [latest("mirror", "6.20.0", false), latest("podinfo", "6.15.0", true)])?.repo).toBe("mirror");
  });

  it("takes the only repository with the chart, and doesn't guess between several", () => {
    expect(releaseUpdate(web, [latest("mirror", "6.20.0", false)])?.version).toBe("6.20.0");
    expect(releaseUpdate(web, [latest("a", "6.20.0", false), latest("b", "6.21.0", false)])).toBeNull();
  });

  it("offers nothing when the installed version is the newest", () => {
    expect(releaseUpdate(web, [latest("podinfo", "6.7.0", true)])).toBeNull();
    expect(releaseUpdate({ ...web, chart: "podinfo-7.0.0" }, [latest("podinfo", "6.15.0", false)])).toBeNull();
  });

  it("offers newer pre-releases only to a release on a pre-release", () => {
    const pre = [latest("podinfo", "6.15.0", true, { latestPrerelease: "7.0.0-rc.1" })];
    expect(releaseUpdate(web, pre)?.version).toBe("6.15.0");
    expect(releaseUpdate({ ...web, chart: "podinfo-7.0.0-beta.1" }, pre)?.version).toBe("7.0.0-rc.1");
  });
});

describe("chartRefs", () => {
  it("asks once per chart and version", () => {
    expect(chartRefs([{ chart: "podinfo-6.7.0" }, { chart: "podinfo-6.7.0" }, { chart: "cert-manager-v1.16.3" }, { chart: "nameless" }]))
      .toEqual(["cert-manager@v1.16.3", "podinfo@6.7.0"]);
  });
});
