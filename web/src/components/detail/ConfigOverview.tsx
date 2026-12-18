// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQueryClient } from "@tanstack/react-query";
import { Copy, Eye, EyeOff, Loader2, Pencil } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";

import { kubeToast } from "@/components/notifications/Toast";
import { Button } from "@/components/ui";
import { useCanI } from "@/hooks/security/useCanI";
import { useLatest } from "@/hooks/useLatest";
import { t } from "@/i18n";
import { apiClient, P } from "@/lib/api";
import { writeClipboard } from "@/lib/clipboard";
import { base64ToBytes } from "@/lib/config-values";
import { detailQueryKey } from "@/lib/detail-key";
import { cn, formatBytes } from "@/lib/utils";
import type { ConfigMap, Secret } from "@/types/kubernetes";

import { ConfigValuesEditor } from "./ConfigValuesEditor";

/** Placeholder the server sends instead of a Secret value. */
const REDACTED = "REDACTED";

/** Decode base64 as UTF-8, returning the raw string when it isn't base64. */
function decodeSecretValue(value: string): string {
  try {
    const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return value;
  }
}

/** The size of a base64 value, decoded. */
function decodedSize(value: string): number {
  try {
    return base64ToBytes(value).length;
  } catch {
    return 0;
  }
}

/**
 * Secret values arrive redacted. Revealing or copying one fetches the real
 * values once, as the user, and keeps them only in this component; editing
 * them fetches them again, so the editor starts from what is saved now.
 */
function useSecretValues(namespace: string | undefined, name: string | undefined) {
  const [secret, setSecret] = useState<Secret | null>(null);
  const [loading, setLoading] = useState(false);
  const fetchSecret = useCallback(async (): Promise<Secret | null> => {
    if (!namespace || !name) return null;
    setLoading(true);
    try {
      const res = await apiClient.get<{ data?: Secret }>(
        `/api/v1/namespaces/${P(namespace)}/secrets/${P(name)}?showValues=true`,
      );
      const obj = res?.data ?? null;
      if (!obj || Object.values(obj.data ?? {}).some((v) => v === REDACTED)) {
        kubeToast.error(t("configOverview.noAccessToValues"));
        return null;
      }
      setSecret(obj);
      return obj;
    } catch (e) {
      kubeToast.apiError(t("configOverview.couldntReadValues"), e);
      return null;
    } finally {
      setLoading(false);
    }
  }, [namespace, name]);
  const load = useCallback(async (): Promise<Record<string, string> | null> => {
    const obj = secret ?? (await fetchSecret());
    return obj ? (obj.data ?? {}) : null;
  }, [secret, fetchSecret]);
  const forget = useCallback(() => setSecret(null), []);
  return { values: secret?.data ?? null, loading, load, fetchSecret, forget };
}

/**
 * Displays ConfigMap or Secret data entries, with reveal and copy for Secret
 * values. ?reveal=1 (x in the Secrets list, as k9s decodes one) reveals them all.
 * Edit values edits them decoded (ConfigValuesEditor), for a user who may
 * patch the object.
 */
export const ConfigOverview = memo(function ConfigOverview({ kind, data, readOnly = false }: {
  kind: string;
  data: ConfigMap | Secret;
  /** The object is gone from the cluster: its values can't be edited. */
  readOnly?: boolean;
}) {
  const isSecret = kind === "secret";
  const entries = data?.data ? Object.entries(data.data) : [];
  const binaryEntries = !isSecret ? Object.entries((data as ConfigMap | undefined)?.binaryData ?? {}) : [];
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [copied, setCopied] = useState<string | null>(null);
  // The object the editor started from, and how many times it did: a reload starts a new editor.
  const [editing, setEditing] = useState<{ object: ConfigMap | Secret; start: number } | null>(null);
  const [loadingConfigMap, setLoadingConfigMap] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const namespace = data?.metadata?.namespace;
  const name = data?.metadata?.name;
  const secret = useSecretValues(namespace, name);
  const resource = isSecret ? "secrets" : "configmaps";
  // The editor saves with a patch of the values changed (PUT .../yaml with a base); until the answer comes the button shows.
  const canUpdate = useCanI(name ? { verb: "patch", group: "", resource, namespace: namespace ?? "", name } : null) !== false;
  const immutable = (data as { immutable?: boolean } | undefined)?.immutable === true;
  const [params] = useSearchParams();
  const revealAll = isSecret && params.get("reveal") === "1";
  const loadValues = useLatest(secret.load);
  useEffect(() => {
    if (!revealAll) return;
    let canceled = false;
    void loadValues.current().then((values) => { if (values && !canceled) setRevealed(new Set(Object.keys(values))); });
    return () => { canceled = true; };
  }, [revealAll, loadValues]);

  const toggleReveal = useCallback(async (key: string) => {
    if (!revealed.has(key) && !(await secret.load())) return;
    setRevealed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, [revealed, secret]);

  const copyValue = useCallback(async (key: string, value: string) => {
    let text = String(value);
    if (isSecret) {
      const values = await secret.load();
      if (!values) return;
      text = decodeSecretValue(values[key] ?? "");
    }
    try {
      await writeClipboard(text);
    } catch {
      kubeToast.error(t("resourceList.copyFailed"));
      return;
    }
    setCopied(key);
    setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500);
  }, [isSecret, secret]);

  // The editor starts from the object as saved now, read whole: what the
  // page shows can be an older copy a watch event trimmed (no
  // last-applied annotation), and applying it would drop what is missing.
  const startEditing = useCallback(async () => {
    const edit = (object: ConfigMap | Secret) => setEditing((prev) => ({ object, start: (prev?.start ?? 0) + 1 }));
    if (isSecret) {
      const obj = await secret.fetchSecret();
      if (obj) edit(obj);
      return;
    }
    if (!namespace || !name) return;
    setLoadingConfigMap(true);
    try {
      const res = await apiClient.get<{ data?: ConfigMap }>(`/api/v1/namespaces/${P(namespace)}/configmaps/${P(name)}`);
      if (res?.data) edit(res.data);
    } catch (e) {
      kubeToast.apiError(t("configValues.couldntRead"), e);
    } finally {
      setLoadingConfigMap(false);
    }
  }, [isSecret, secret, namespace, name]);

  const doneEditing = useCallback((saved: boolean) => {
    setEditing(null);
    if (saved) {
      // What was revealed before is the old values.
      secret.forget();
      setRevealed(new Set());
      void queryClient.invalidateQueries({ queryKey: detailQueryKey("", isSecret ? "secrets" : "configmaps", namespace ?? "", name ?? ""), exact: true });
    }
    requestAnimationFrame(() => editButton.current?.focus());
  }, [secret, queryClient, isSecret, namespace, name]);

  const canEdit = canUpdate && !immutable && !!name && !readOnly;

  return (
    <div className="kg-card-flat p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="kg-section-title">{isSecret ? t("configOverview.secretData") : t("configOverview.configMapData")}</h2>
        {canEdit && !editing && (
          <Button ref={editButton} size="xs" iconLeft={<Pencil className="size-3" />} onClick={() => void startEditing()} loading={isSecret ? secret.loading : loadingConfigMap}>
            {t("configValues.edit")}
          </Button>
        )}
      </div>
      {immutable && <p className="text-xs text-content-tertiary">{isSecret ? t("configValues.immutableSecret") : t("configValues.immutableConfigMap")}</p>}
      {editing ? (
        <ConfigValuesEditor key={editing.start} kind={isSecret ? "secret" : "configmap"} object={editing.object} onDone={doneEditing} onReload={startEditing} />
      ) : (
        <>
          {entries.length === 0 && binaryEntries.length === 0 && <p className="text-xs text-content-tertiary">{t("configOverview.noDataEntries")}</p>}
          <div className="space-y-2">
            {entries.map(([key, val]) => {
              const isRevealed = revealed.has(key);
              const displayValue = isSecret
                ? (isRevealed && secret.values ? decodeSecretValue(secret.values[key] ?? "") : "••••••••")
                : String(val).slice(0, 500);
              return (
                <div key={key} className="p-3 rounded-lg bg-surface-inset border border-border">
                  <div className="flex items-center justify-between mb-1">
                    <div className="text-xs font-mono font-medium text-content">{key}</div>
                    <div className="flex items-center gap-1">
                      {isSecret && (
                        <button
                          onClick={() => void toggleReveal(key)}
                          disabled={secret.loading}
                          className="p-1 rounded text-content-tertiary hover:text-content hover:bg-surface-primary transition-colors"
                          aria-label={isRevealed ? t("configOverview.hide", { key }) : t("configOverview.reveal", { key })}
                        >
                          {secret.loading && !isRevealed
                            ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            : isRevealed ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        </button>
                      )}
                      <button
                        onClick={() => void copyValue(key, String(val))}
                        className={cn(
                          "p-1 rounded transition-colors",
                          copied === key ? "text-status-success" : "text-content-tertiary hover:text-content hover:bg-surface-primary",
                        )}
                        aria-label={t("configOverview.copy", { key })}
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <pre className="text-xs text-content-tertiary font-mono whitespace-pre-wrap break-all max-h-24 overflow-y-auto">
                    {displayValue}
                  </pre>
                </div>
              );
            })}
            {binaryEntries.map(([key, val]) => (
              <div key={key} className="p-3 rounded-lg bg-surface-inset border border-border">
                <div className="mb-1 text-xs font-mono font-medium text-content">{key}</div>
                <p className="text-xs italic text-content-tertiary">{t("configValues.binary", { size: formatBytes(decodedSize(val)) })}</p>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
});
