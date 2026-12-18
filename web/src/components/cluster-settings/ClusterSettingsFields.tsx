// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The controls of a cluster's settings in Settings › Clusters: which
 * cluster, the name to show, the namespace to open, and the Prometheus
 * KubeGlass reads its usage from. The marks and the color have their own
 * controls (components/fleet/ClusterMarks). Text saves when the field
 * loses focus or on Enter; Esc puts back what was saved.
 */
import { Check } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { Select } from "@/components/ui";
import { useClusterNameOf } from "@/hooks/cluster/useClusterName";
import { useMyClusterSettings } from "@/hooks/cluster/useClusterSettingsSync";
import { useContexts, useNamespaces } from "@/hooks/kube-query/resource-hooks";
import { useClusterServerSettings, useSetClusterPrometheus } from "@/hooks/settings/useClusterServerSettings";
import { useOnChange } from "@/hooks/useOnChange";
import { t } from "@/i18n";
import { namespaceNameProblem } from "@/lib/namespace-name";
import { plainError } from "@/lib/plain-error";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

const MAX_NAME = 100;

/** Why a namespace name isn't one, or undefined. */
export function namespaceProblem(v: string): string | undefined {
  return v ? namespaceNameProblem(v) : undefined;
}

/** Why a Prometheus URL isn't one, or undefined. */
export function prometheusUrlProblem(v: string): string | undefined {
  if (!v) return undefined;
  try {
    const u = new URL(v);
    return (u.protocol === "http:" || u.protocol === "https:") && u.host ? undefined : t("clusterSettings.prometheusInvalid");
  } catch {
    return t("clusterSettings.prometheusInvalid");
  }
}

function TextSetting({ label, value, placeholder, onSave, problem, mono, disabled, list, status }: {
  label: string;
  value: string;
  placeholder?: string;
  onSave: (value: string) => void;
  problem?: (value: string) => string | undefined;
  mono?: boolean;
  disabled?: boolean;
  /** The id of a datalist to suggest from. */
  list?: string;
  /** Under the field: saving, saved, or why it failed. */
  status?: ReactNode;
}) {
  const [draft, setDraft] = useState(value);
  useOnChange(value, setDraft);
  const error = problem?.(draft.trim());
  const errorId = useId();
  const commit = () => {
    const next = draft.trim();
    if (!error && next !== value) onSave(next);
  };
  return (
    <div className="w-full sm:w-72">
      <input
        type="text"
        value={draft}
        disabled={disabled}
        list={list}
        spellCheck={false}
        autoComplete="off"
        placeholder={placeholder}
        aria-label={label}
        aria-invalid={!!error || undefined}
        aria-describedby={error ? errorId : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape" && draft !== value) {
            e.stopPropagation();
            setDraft(value);
          }
        }}
        className={cn("kg-input h-7 w-full px-2 py-0 text-xs disabled:opacity-60", mono && "font-mono", error && "border-status-error")}
      />
      <p id={errorId} aria-live="polite" className={cn("mt-1 text-xs", error ? "text-status-error" : "text-content-tertiary", !error && !status && "sr-only")}>
        {error ?? status}
      </p>
    </div>
  );
}

/** Which cluster the section sets; shown only when the kubeconfig has more than one. */
export function ClusterPicker({ value, onChange }: { value: string; onChange: (context: string) => void }) {
  const { data: contexts } = useContexts();
  const nameOf = useClusterNameOf();
  const current = useAppStore((s) => s.currentContext);
  const names = (contexts ?? []).map((c) => c.name);
  if (!names.includes(value)) names.unshift(value);
  return (
    <Select
      value={value}
      onChange={onChange}
      aria-label={t("clusterSettings.cluster")}
      className="h-7 max-w-full py-0 pl-2 pr-7 text-xs sm:w-72"
      options={names.map((n) => {
        const { name, renamed } = nameOf(n);
        const label = renamed ? `${name} · ${n}` : n;
        return { value: n, label: n === current ? t("clusterSettings.currentOption", { cluster: label }) : label };
      })}
    />
  );
}

/** The name to show instead of the context's. */
export function DisplayNameField({ context }: { context: string }) {
  const own = useAppStore((s) => s.clusterMarks?.[context]?.displayName ?? "");
  const setClusterMark = useAppStore((s) => s.setClusterMark);
  const { data: contexts } = useContexts();
  const fromKubeconfig = contexts?.find((c) => c.name === context)?.displayName;
  return (
    <TextSetting
      label={t("clusterSettings.displayNameOf", { cluster: context })}
      value={own}
      placeholder={fromKubeconfig || context}
      onSave={(v) => setClusterMark(context, { displayName: v || undefined })}
      problem={(v) => (v.length > MAX_NAME ? t("clusterSettings.displayNameTooLong", { max: MAX_NAME }) : undefined)}
    />
  );
}

/** The namespace switching to the cluster opens. Namespaces are suggested for the current cluster. */
export function DefaultNamespaceField({ context }: { context: string }) {
  const own = useAppStore((s) => s.clusterMarks?.[context]?.defaultNamespace ?? "");
  const current = useAppStore((s) => s.currentContext);
  const setClusterMark = useAppStore((s) => s.setClusterMark);
  const { data: contexts } = useContexts();
  const kubeconfigNamespace = contexts?.find((c) => c.name === context)?.namespace;
  const { data: namespaces } = useNamespaces({ enabled: context === current });
  const listId = useId();
  return (
    <>
      <TextSetting
        label={t("clusterSettings.defaultNamespaceOf", { cluster: context })}
        value={own}
        mono
        list={context === current ? listId : undefined}
        placeholder={kubeconfigNamespace ? t("clusterSettings.defaultNamespaceExample", { namespace: kubeconfigNamespace }) : t("clusterSettings.defaultNamespaceNone")}
        onSave={(v) => setClusterMark(context, { defaultNamespace: v || undefined })}
        problem={namespaceProblem}
      />
      {context === current && (
        <datalist id={listId}>
          {(namespaces ?? []).map((ns) => <option key={ns.metadata.name} value={ns.metadata.name} />)}
        </datalist>
      )}
    </>
  );
}

/** Whether the server or this browser keeps the user's cluster settings, for the section's note. */
export function useSettingsStorage(): { onServer: boolean; user?: string } {
  const { data } = useMyClusterSettings();
  return { onServer: data?.storage === "server", user: data?.user };
}

/** The Prometheus KubeGlass reads the cluster's usage from: for everyone, and only admins change it. */
export function PrometheusField({ context }: { context: string }) {
  const { data, error: loadError } = useClusterServerSettings();
  const save = useSetClusterPrometheus();
  const value = data?.clusters?.[context]?.prometheus_url ?? "";
  // What was last saved from here; the parent keys this by cluster.
  const [saved, setSaved] = useState<string>();
  const status = save.isPending
    ? t("clusterSettings.saving")
    : save.error
      ? <span className="text-status-error">{plainError(save.error).cause}</span>
      : saved !== undefined && saved === value
        ? <span className="inline-flex items-center gap-1 text-status-success"><Check className="size-3" aria-hidden />{saved ? t("clusterSettings.prometheusSaved") : t("clusterSettings.prometheusCleared")}</span>
        : !data?.editable && data
          ? t("clusterSettings.prometheusAdminsOnly")
          : loadError ? plainError(loadError).cause : undefined;
  return (
    <TextSetting
      label={t("clusterSettings.prometheusOf", { cluster: context })}
      value={value}
      mono
      disabled={!data?.editable || save.isPending}
      placeholder={t("clusterSettings.prometheusPlaceholder")}
      problem={prometheusUrlProblem}
      status={status}
      onSave={(url) => save.mutate({ cluster: context, url }, { onSuccess: () => setSaved(url) })}
    />
  );
}
