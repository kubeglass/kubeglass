// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { appStorage } from "@/lib/app-storage";

/** Chart repositories most people install from, offered in the catalog and upgrades. */
export const POPULAR_REPOS: { name: string; url: string }[] = [
  { name: "bitnami", url: "https://charts.bitnami.com/bitnami" },
  { name: "ingress-nginx", url: "https://kubernetes.github.io/ingress-nginx" },
  { name: "jetstack", url: "https://charts.jetstack.io" },
  { name: "prometheus-community", url: "https://prometheus-community.github.io/helm-charts" },
  { name: "grafana", url: "https://grafana.github.io/helm-charts" },
];

/** Charts whose usual repository is known. */
const CHART_REPOS: Record<string, string> = {
  "ingress-nginx": "ingress-nginx",
  "cert-manager": "jetstack",
  "kube-prometheus-stack": "prometheus-community",
  prometheus: "prometheus-community",
  alertmanager: "prometheus-community",
  "prometheus-node-exporter": "prometheus-community",
  "kube-state-metrics": "prometheus-community",
  grafana: "grafana",
  loki: "grafana",
  tempo: "grafana",
  mimir: "grafana",
};

/** The repository a chart most likely came from, or "" when it isn't known. */
export function guessChartRepo(chart: string): string {
  const repo = CHART_REPOS[chart];
  return POPULAR_REPOS.find((r) => r.name === repo)?.url ?? "";
}

const releaseKey = (r: { namespace: string; name: string }) => `kg-helm-repo:${r.namespace}/${r.name}`;
const chartKey = (chart: string) => `kg-helm-chart-repo:${chart}`;

/**
 * Remember the repository a release's chart came from, for its next upgrade
 * and for other releases of the same chart. Helm doesn't record it.
 */
export function rememberChartRepo(release: { namespace: string; name: string }, chart: string, url: string): void {
  appStorage.setItem(releaseKey(release), url);
  appStorage.setItem(chartKey(chart), url);
}

/** The repository last used for this release, or else for this chart, or "". */
export function rememberedChartRepo(release: { namespace: string; name: string }, chart: string): string {
  return appStorage.getItem(releaseKey(release)) ?? appStorage.getItem(chartKey(chart)) ?? "";
}

/**
 * A release's chart field, "kube-prometheus-stack-45.7.1", split into the
 * chart's name and version.
 */
export function splitChart(chart: string): { name: string; version: string } {
  // Versions are SemVer, some with a leading v (cert-manager-v1.15.0), and
  // a pre-release may have hyphens of its own (app-1.0.0-1): the version
  // starts at the first hyphen that a whole version follows.
  const m = /^(.+?)-(v?\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/.exec(chart);
  return m ? { name: m[1]!, version: m[2]! } : { name: chart, version: "" };
}

/** Whether a version is a SemVer pre-release, such as 2.0.0-rc.1. */
export function isPrerelease(version: string): boolean {
  return /^v?\d+(\.\d+){0,2}-/.test(version.split("+")[0]!);
}

/**
 * Compares two SemVer versions (a leading v allowed): negative when a is
 * older, positive when newer, 0 when the same or either doesn't parse.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(v.trim());
    return m ? { core: [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)], pre: m[4]?.split(".") ?? [] } : null;
  };
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) {
    if (x.core[i] !== y.core[i]) return x.core[i]! - y.core[i]!;
  }
  // A release is newer than its pre-releases.
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** The newest version of a chart in one configured repository (GET /api/v1/helm/charts/latest). */
export interface ChartLatest {
  chart: string;
  version?: string;
  repo: string;
  repoURL: string;
  latest: string;
  latestAppVersion?: string;
  latestPrerelease?: string;
  /** Whether the repository has the installed version, a sign the release came from it. */
  hasVersion: boolean;
  indexUpdated?: string;
}

/** A newer chart version a release can upgrade to, and where it is. */
export interface ReleaseUpdate {
  current: string;
  version: string;
  appVersion?: string;
  repo: string;
  repoURL: string;
  indexUpdated?: string;
}

const sameURL = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/**
 * The newer version of a release's chart, from the repository it came
 * from: the one last used to upgrade it, else one that has the installed
 * version, else the only one with the chart. A release on a pre-release is
 * offered newer pre-releases too.
 */
export function releaseUpdate(release: { namespace: string; name: string; chart: string }, candidates: readonly ChartLatest[]): ReleaseUpdate | null {
  const { name, version } = splitChart(release.chart);
  if (!version) return null;
  const mine = candidates.filter((c) => c.chart === name);
  const remembered = rememberedChartRepo(release, name);
  const from = (remembered ? mine.find((c) => sameURL(c.repoURL, remembered)) : undefined)
    ?? mine.find((c) => c.hasVersion)
    ?? (mine.length === 1 ? mine[0] : undefined);
  if (!from) return null;
  const target = isPrerelease(version) && from.latestPrerelease ? from.latestPrerelease : from.latest;
  if (!target || compareVersions(target, version) <= 0) return null;
  return {
    current: version,
    version: target,
    appVersion: target === from.latest ? from.latestAppVersion : undefined,
    repo: from.repo,
    repoURL: from.repoURL,
    indexUpdated: from.indexUpdated,
  };
}

/** "podinfo@6.7.0" for each distinct chart of these releases, to ask for newer versions. */
export function chartRefs(releases: readonly { chart: string }[]): string[] {
  const refs = new Set<string>();
  for (const r of releases) {
    const { name, version } = splitChart(r.chart);
    if (name && version) refs.add(`${name}@${version}`);
  }
  return [...refs].sort();
}
