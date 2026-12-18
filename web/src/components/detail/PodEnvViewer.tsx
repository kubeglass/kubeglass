// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * PodEnvViewer - Displays resolved environment variables for a pod container.
 *
 * Shows the source of each variable (inline, ConfigMap, Secret, field ref)
 * and marks the values the container doesn't get. The server never sends a
 * Secret's values: a Secret's variable links to the Secret's page, opened
 * with its values shown.
 */
import {
  Eye,
  FileKey,
  Key,
  Loader2,
  Settings,
  Tag,
} from "lucide-react";
import { memo, useState } from "react";
import { Link } from "react-router";

import { ScrollX } from "@/components/shared/ScrollX";
import { Select } from "@/components/ui";
import { type ResolvedEnvVar, usePodEnv } from "@/hooks/resources/usePodEnv";
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { cn } from "@/lib/utils";

/** A container whose variables the viewer can show. */
export interface PodEnvContainer {
  name: string;
  /** A native sidecar (an init container that keeps running) or another init container. */
  role?: "sidecar" | "init";
}

interface ContainerSpec { name: string; restartPolicy?: string }

/** The pod's containers, then its native sidecars, then its other init containers. */
export function podEnvContainers(spec: { containers?: ContainerSpec[]; initContainers?: ContainerSpec[] }): PodEnvContainer[] {
  const init = spec.initContainers ?? [];
  return [
    ...(spec.containers ?? []).map((c) => ({ name: c.name })),
    ...init.filter((c) => c.restartPolicy === "Always").map((c) => ({ name: c.name, role: "sidecar" as const })),
    ...init.filter((c) => c.restartPolicy !== "Always").map((c) => ({ name: c.name, role: "init" as const })),
  ];
}

function containerLabel(c: PodEnvContainer): string {
  if (c.role === "sidecar") return t("podEnv.sidecarOption", { name: c.name });
  if (c.role === "init") return t("podEnv.initOption", { name: c.name });
  return c.name;
}

/** The Secret a variable comes from, from its source ("secret/db:token"). */
function secretOf(env: ResolvedEnvVar): string | undefined {
  if (env.source !== "secret" || !env.sourceDetail.startsWith("secret/")) return undefined;
  return env.sourceDetail.slice("secret/".length).split(":")[0] || undefined;
}

/**
 * Each source's badge: its tint and its icon's color. The label is in a text
 * color: a chart color on its own tint is under 4.5:1 for several of them
 * (amber 2.8:1 in light).
 */
const SOURCE_STYLE: Record<string, { icon: typeof Tag; tint: string; iconColor: string; label: string }> = {
  inline:    { icon: Tag,      tint: "bg-surface-inset", iconColor: "", get label() { return t("podEnv.inline"); } },
  configmap: { icon: Settings, tint: "bg-chart-6-muted", iconColor: "text-chart-6", label: "ConfigMap" },
  secret:    { icon: Key,      tint: "bg-chart-4-muted", iconColor: "text-chart-4", get label() { return t("podEnv.secret"); } },
  fieldRef:  { icon: FileKey,  tint: "bg-chart-2-muted", iconColor: "text-chart-2", label: "FieldRef" },
  resourceFieldRef: { icon: FileKey, tint: "bg-chart-3-muted", iconColor: "text-chart-3", get label() { return t("podEnv.resource"); } },
};

function SourceBadge({ source, detail }: { source: string; detail?: string }) {
  const style = SOURCE_STYLE[source] ?? SOURCE_STYLE.inline!;
  const Icon = style.icon;
  return (
    <span
      className={cn("inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-medium text-content-secondary", style.tint)}
      title={detail || source}
    >
      <Icon className={cn("h-2.5 w-2.5", style.iconColor)} aria-hidden="true" />
      {style.label}
    </span>
  );
}

const EnvRow = memo(function EnvRow({ env, namespace }: { env: ResolvedEnvVar; namespace: string }) {
  const secret = secretOf(env);
  const base = secret ? hrefFor({ kind: "Secret", namespace, name: secret }) : undefined;
  const href = base && !env.unset ? `${base}${base.includes("?") ? "&" : "?"}reveal=1` : undefined;
  const muted = env.overridden || env.unset;

  return (
    <tr className={cn("border-b border-border/50 hover:bg-surface-inset/50 transition-colors", muted && "text-content-tertiary")}>
      <td className={cn("py-1.5 px-2 font-mono text-xs font-medium align-top whitespace-nowrap", muted ? "text-content-tertiary" : "text-content")}>
        {env.name}
      </td>
      <td className="py-1.5 px-2 text-xs text-content-secondary align-top">
        <div className="flex items-center gap-1.5 min-w-0">
          {env.unset ? (
            <span className="text-content-tertiary">{t("podEnv.unset")}</span>
          ) : (
            <span className={cn("font-mono break-all", (env.masked || env.overridden) && "text-content-tertiary", env.overridden && "line-through")}>
              {env.value || "-"}
            </span>
          )}
          {href && (
            <Link
              to={href}
              className="flex-shrink-0 p-0.5 rounded hover:bg-surface-inset transition-colors"
              aria-label={t("podEnv.showSecretValues", { name: secret })}
              title={t("podEnv.showSecretValues", { name: secret })}
            >
              <Eye className="h-3 w-3 text-content-tertiary" aria-hidden />
            </Link>
          )}
        </div>
        {env.overridden && (
          <div className="mt-0.5 text-content-tertiary">
            {t("podEnv.overriddenBy", { source: env.overriddenBy === "inline" ? "env" : env.overriddenBy })}
          </div>
        )}
      </td>
      <td className="py-1.5 px-2 align-top">
        <SourceBadge source={env.source} detail={env.sourceDetail} />
      </td>
    </tr>
  );
});

interface PodEnvViewerProps {
  namespace: string;
  podName: string;
  containers: PodEnvContainer[];
}

export const PodEnvViewer = memo(function PodEnvViewer({
  namespace,
  podName,
  containers,
}: PodEnvViewerProps) {
  const [selectedContainer, setSelectedContainer] = useState(containers[0]?.name ?? "");
  const [filter, setFilter] = useState("");

  const { data, isLoading, error } = usePodEnv(
    namespace,
    podName,
    selectedContainer || undefined
  );

  const envList = data?.env ?? [];
  // Each name the container gets once: not the values replaced, the optional references that find nothing, nor the sources that couldn't be read.
  const variables = envList.filter((e) => !e.overridden && !e.unset && e.source !== "envFrom").length;
  // Keyed by place in the whole list: a name can come from several sources, and from one twice.
  const filtered = envList.map((env, i) => ({ env, key: `${i}:${env.name}` })).filter(({ env: e }) => {
    if (!filter) return true;
    const f = filter.toLowerCase();
    return (
      e.name.toLowerCase().includes(f) ||
      e.value.toLowerCase().includes(f) ||
      e.source.toLowerCase().includes(f)
    );
  });

  // A single container without variables has nothing to show.
  if (!isLoading && !error && envList.length === 0 && containers.length <= 1) return null;

  return (
    <div className="kg-card-flat p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="kg-section-title">
          {t("podEnv.environmentVariables")}
        </h3>
        <div className="flex items-center gap-2">
          {containers.length > 1 && (
            <Select
              value={selectedContainer}
              onChange={setSelectedContainer}
              className="text-xs"
              aria-label={t("podEnv.selectContainer")}
              options={containers.map((c) => ({ value: c.name, label: containerLabel(c) }))}
            />
          )}
          <input
            type="text"
            placeholder={t("common.filterPlaceholder")}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="kg-input px-2 py-1 text-xs w-36"
          />
        </div>
      </div>

      {isLoading && (
        <div className="flex items-center justify-center py-6">
          <Loader2 className="h-5 w-5 animate-spin text-content-tertiary" />
        </div>
      )}

      {error && (
        <p className="text-xs text-status-error">
          {t("podEnv.failedToLoadEnv")} {error instanceof Error ? error.message : t("podEnv.unknown")}
        </p>
      )}

      {!isLoading && !error && filtered.length === 0 && (
        <p className="text-xs text-content-tertiary py-4 text-center">
          {envList.length === 0 ? t("podEnv.noEnvironmentVariables") : t("podEnv.noVariablesMatchFilter")}
        </p>
      )}

      {filtered.length > 0 && (
        <ScrollX label={t("podEnv.environmentVariables")}>
          <table className="kg-table">
            <thead>
              <tr className="border-b border-border text-xs text-content-tertiary">
                <th className="py-1.5 px-2 font-medium">{t("common.name")}</th>
                <th className="py-1.5 px-2 font-medium">{t("podEnv.value")}</th>
                <th className="py-1.5 px-2 font-medium">{t("common.source")}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(({ env, key }) => (
                <EnvRow key={key} env={env} namespace={namespace} />
              ))}
            </tbody>
          </table>
        </ScrollX>
      )}

      {data && envList.length > 0 && (
        <div className="text-xs text-content-tertiary">
          {t("podEnvViewer.n.variable", { count: variables })} {t("podEnv.fromContainerLdquoRdquo", { containerName: data.containerName })}
        </div>
      )}
    </div>
  );
});
