// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The per-cluster settings in demo mode: the browser keeps the user's, as
 * in local mode, and the Prometheus URLs an admin sets stay until the page
 * reloads.
 */
import { envelope } from "./helpers";

const prometheus: Record<string, { prometheus_url?: string }> = {};

const serverSettings = () => envelope({ clusters: { ...prometheus }, editable: true });

/** The demo's answer to a cluster settings request, or undefined for other paths. */
export function demoClusterSettings(path: string, method: string, body: unknown): unknown {
  if (path === "/api/v1/me/clusters") return envelope({ storage: "browser", clusters: {} });
  if (path === "/api/v1/settings/clusters" && method === "GET") return serverSettings();
  const match = /^\/api\/v1\/settings\/clusters\/([^/]+)$/.exec(path);
  if (match?.[1] && method === "PUT") {
    const cluster = decodeURIComponent(match[1]);
    const url = ((body as { prometheus_url?: string } | undefined)?.prometheus_url ?? "").trim().replace(/\/+$/, "");
    if (url) prometheus[cluster] = { prometheus_url: url };
    else delete prometheus[cluster];
    return serverSettings();
  }
  return undefined;
}
