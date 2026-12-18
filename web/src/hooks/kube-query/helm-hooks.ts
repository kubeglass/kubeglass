// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { apiClient } from "@/lib/api";
import { POLL_INTERVALS } from "@/lib/constants";
import { useAppStore } from "@/stores/appStore";
import type { APIEnvelope, HelmRelease, HelmReleaseHistory } from "@/types/kubernetes";

import { kubeRetry } from "./polling";
import { whileSameList } from "./resource-hooks";

// Helm hooks

/**
 * Release as the server sends it (api.HelmRelease): `revision` is a string,
 * the app version is `app_version`, and `updated` is RFC 3339
 * ("2006-01-02T15:04:05Z"). Servers before RFC 3339 sent Go's time.String()
 * ("2006-01-02 15:04:05.999 -0700 MST"); goTimeToISO still accepts that.
 */
interface HelmReleaseWire {
  readonly name: string;
  readonly namespace: string;
  readonly revision: string | number;
  readonly updated: string;
  readonly status: HelmRelease["status"];
  readonly chart: string;
  readonly app_version?: string;
  readonly appVersion?: string;
  readonly description?: string;
}

/**
 * Return `updated` as an ISO 8601 string Date can parse. RFC 3339 values pass
 * through unchanged; Go's time.String() output from older servers is converted.
 */
export function goTimeToISO(value: string): string {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)? ([+-]\d{2})(\d{2})/.exec(value);
  if (!m) return value;
  const frac = m[3] ? m[3].slice(0, 4) : "";
  return `${m[1]}T${m[2]}${frac}${m[4]}:${m[5]}`;
}

function normalizeRelease(r: HelmReleaseWire): HelmRelease & { description: string } {
  return {
    name: r.name,
    namespace: r.namespace,
    revision: Number(r.revision) || 0,
    updated: goTimeToISO(r.updated ?? ""),
    status: r.status,
    chart: r.chart,
    appVersion: r.appVersion ?? r.app_version ?? "",
    description: r.description ?? "",
  };
}

/**
 * The Helm releases in namespace, or in every namespace without one. One
 * namespace is asked for by name, so a user who may read Helm's records
 * only there gets its releases.
 */
export function useHelmReleases(opts?: { enabled?: boolean; namespace?: string }) {
  const namespace = opts?.namespace ?? "";
  return useQuery<HelmRelease[], Error>({
    queryKey: ["helm-releases", namespace],
    queryFn: async ({ signal }) => {
      const path = namespace ? `/api/v1/helm/releases?namespace=${encodeURIComponent(namespace)}` : "/api/v1/helm/releases";
      const res = await apiClient.get<APIEnvelope<HelmReleaseWire[]>>(path, { signal });
      return (res?.data ?? []).map(normalizeRelease);
    },
    refetchInterval: POLL_INTERVALS.SLOW,
    enabled: opts?.enabled,
    retry: kubeRetry,
    // No placeholder: another namespace's releases, kept while this one's
    // load, would offer to uninstall or roll back releases not picked.
  });
}

/**
 * A release's revisions. Nothing shows while another release's load: their
 * revisions under this one's name would offer to roll it back to theirs.
 */
export function useHelmReleaseHistory(namespace: string, name: string, opts?: { enabled?: boolean }) {
  return useQuery<HelmReleaseHistory[], Error>({
    queryKey: ["helm-history", namespace, name],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<HelmReleaseWire[]>>(
        `/api/v1/helm/releases/${namespace}/${name}/history`,
        { signal }
      );
      return (res?.data ?? []).map(normalizeRelease);
    },
    enabled: (opts?.enabled ?? true) && !!namespace && !!name,
    staleTime: 30_000,
    retry: kubeRetry,
  });
}

/**
 * A release's user-supplied values (helm get values), or with all the
 * computed ones, the chart's defaults included; of the current revision or
 * the one given. Switching between those keeps the last ones on screen
 * (isPlaceholderData) while the next load; another release's never show.
 */
export function useHelmReleaseValues(namespace: string, name: string, opts?: { enabled?: boolean; all?: boolean; revision?: number }) {
  const all = opts?.all ?? false;
  const revision = opts?.revision ?? 0;
  const key = ["helm-values", namespace, name, all, revision] as const;
  return useQuery<Record<string, unknown>, Error>({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const q = new URLSearchParams();
      if (all) q.set("all", "true");
      if (revision) q.set("revision", String(revision));
      const qs = q.toString();
      const res = await apiClient.get<APIEnvelope<Record<string, unknown>>>(
        `/api/v1/helm/releases/${namespace}/${name}/values${qs ? `?${qs}` : ""}`,
        { signal }
      );
      return res?.data ?? {};
    },
    enabled: (opts?.enabled ?? true) && !!namespace && !!name,
    staleTime: 30_000,
    retry: kubeRetry,
    placeholderData: whileSameList<Record<string, unknown>>(key, 3),
  });
}

/** What a release's chart printed after its last install or upgrade, and the objects it made. */
interface HelmReleaseDetail {
  readonly notes: string;
  readonly manifest: string;
}

/** The query key of useHelmRelease. */
function helmReleaseKey(namespace: string, name: string, revision: number, showValues: boolean) {
  return ["helm-release", namespace, name, revision, ...(showValues ? ["values"] : [])];
}

/**
 * A release's notes and manifest, of the current revision or the one given.
 * The server shows each Secret value in the manifest as a hash of it;
 * showValues asks for the values, which it shows where the user may read
 * Secrets. Those aren't kept once the view stops asking for them, nor when
 * switchContext puts the cluster's cache aside (meta.secretValues).
 */
export function useHelmRelease(namespace: string, name: string, opts?: { enabled?: boolean; revision?: number; showValues?: boolean }) {
  const revision = opts?.revision ?? 0;
  const showValues = opts?.showValues ?? false;
  return useQuery<HelmReleaseDetail, Error>({
    queryKey: helmReleaseKey(namespace, name, revision, showValues),
    queryFn: async ({ signal }) => {
      const q = new URLSearchParams();
      if (revision) q.set("revision", String(revision));
      if (showValues) q.set("showValues", "true");
      const qs = q.toString();
      const res = await apiClient.get<APIEnvelope<Partial<HelmReleaseDetail>>>(
        `/api/v1/helm/releases/${namespace}/${name}${qs ? `?${qs}` : ""}`,
        { signal }
      );
      return { notes: res?.data?.notes ?? "", manifest: res?.data?.manifest ?? "" };
    },
    enabled: (opts?.enabled ?? true) && !!namespace && !!name,
    staleTime: showValues ? 0 : 30_000,
    ...(showValues && { gcTime: 0, meta: { secretValues: true } }),
    retry: kubeRetry,
  });
}

/**
 * The Secret values of a release's manifest, for a view that shows them
 * when asked: toggle shows or hides them, and data is the manifest with
 * them while they are shown and enabled. They are shown for this release,
 * cluster and Act As identity only, so opening another or switching shows
 * hashes again, also on coming back, until asked again. The cache holds
 * them only while they are on screen.
 */
export function useHelmReleaseSecretValues(namespace: string, name: string, opts: { enabled: boolean }) {
  const qc = useQueryClient();
  const cluster = useAppStore((s) => s.currentContext);
  const actAs = useAppStore((s) => s.impersonation);
  const showing = JSON.stringify([cluster, actAs?.user ?? "", actAs?.groups ?? [], namespace, name]);
  const [shownFor, setShownFor] = useState("");
  // Shown for another release, cluster or identity: hidden for good.
  if (shownFor !== "" && shownFor !== showing) setShownFor("");
  const shown = shownFor === showing && !!namespace && !!name;
  const asking = shown && opts.enabled;
  // Without the values, this follows the release's own query, which the
  // view has, and asks for nothing.
  const query = useHelmRelease(namespace, name, { enabled: asking, showValues: asking });
  const toggle = () => {
    if (shown) {
      qc.removeQueries({ queryKey: helmReleaseKey(namespace, name, 0, true), exact: true });
      setShownFor("");
    } else {
      setShownFor(showing);
    }
  };
  return {
    shown,
    toggle,
    data: asking ? query.data : undefined,
    isLoading: asking && query.isLoading,
    isError: asking && query.isError,
  };
}
