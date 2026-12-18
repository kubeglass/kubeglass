// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Import from k9s: what KubeGlass found in k9s's plugins.yaml, hotkeys.yaml
 * and aliases.yaml, entry by entry with what maps and what doesn't, then
 * the extensions file with it added. The server keeps the old file as a
 * backup when it writes the new one.
 */
import { CircleCheck, CircleMinus, CircleSlash, Loader2, PencilLine } from "lucide-react";
import { useMemo } from "react";

import { kubeToast } from "@/components/notifications/Toast";
import { QueryError } from "@/components/shared/QueryError";
import { Button } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { type K9sEntry, useK9sImport, useSaveExtensions } from "@/hooks/useExtensions";
import { t } from "@/i18n";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";

const STATUS_ORDER: K9sEntry["status"][] = ["maps", "changed", "exists", "skipped"];

const STATUS_ICON = {
  maps: <CircleCheck className="size-3.5 text-status-success" aria-hidden />,
  changed: <PencilLine className="size-3.5 text-status-warning" aria-hidden />,
  exists: <CircleMinus className="size-3.5 text-content-tertiary" aria-hidden />,
  skipped: <CircleSlash className="size-3.5 text-content-tertiary" aria-hidden />,
} as const;

export function K9sImportDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const preview = useK9sImport(open);
  const save = useSaveExtensions();
  const data = preview.data;
  const groups = useMemo(() => STATUS_ORDER.map((status) => ({ status, entries: (data?.entries ?? []).filter((e) => e.status === status) })).filter((g) => g.entries.length > 0), [data]);
  const adding = (data?.entries ?? []).filter((e) => e.status === "maps" || e.status === "changed").length;

  const write = async () => {
    if (!data) return;
    try {
      const saved = await save.mutateAsync({ content: data.content, baseHash: data.baseHash });
      kubeToast.success(saved?.backup ? t("extensionsEditor.k9s.writtenBackup", { count: adding, backup: saved.backup }) : t("extensionsEditor.k9s.written", { count: adding }));
      onClose();
    } catch (e) {
      kubeToast.error(e instanceof ApiError && e.status === 409 && e.errorCode === "conflict" ? t("extensionsEditor.k9s.changed") : e instanceof Error ? e.message : t("extensionsEditor.saveFailed"));
      void preview.refetch();
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title={t("extensionsEditor.k9s.title")} description={t("extensionsEditor.k9s.description")} size="xl" preventBackdropClose={save.isPending}>
      {preview.isLoading ? (
        <div className="flex justify-center py-8" role="status" aria-label={t("extensionsEditor.k9s.reading")}><Loader2 className="size-5 animate-spin text-content-tertiary" aria-hidden /></div>
      ) : preview.isError ? (
        <QueryError error={preview.error} onRetry={() => void preview.refetch()} compact />
      ) : !data?.dir ? (
        <div className="space-y-2 py-2 kg-text-body text-content-secondary">
          <p>{t("extensionsEditor.k9s.none")}</p>
          <ul className="list-disc pl-5 font-mono kg-text-small">
            {(data?.looked ?? []).map((d) => <li key={d} className="break-all">{d}</li>)}
          </ul>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="kg-text-small text-content-secondary">
            <p>{t("extensionsEditor.k9s.from")} <code className="break-all font-mono text-content">{data.dir}</code></p>
            <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
              {data.files.map((f) => (
                <li key={f.name} className={cn(!f.found && "text-content-tertiary")}>
                  <span className="font-mono">{f.name}</span>{" "}
                  {f.problem ? <span className="text-status-error">{f.problem}</span> : f.found ? t("extensionsEditor.k9s.read") : t("extensionsEditor.k9s.notThere")}
                </li>
              ))}
            </ul>
          </div>
          {/* The entries scroll; the buttons under them stay in view. */}
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll area takes focus so the keyboard can scroll it (WCAG 2.1.1) */}
          <div tabIndex={0} className="max-h-[50dvh] space-y-4 overflow-y-auto rounded-md pr-1 focus-visible:outline-offset-2" aria-label={t("extensionsEditor.k9s.entries")} role="group">
          {groups.map((g) => (
            <section key={g.status} aria-labelledby={`k9s-${g.status}`}>
              <h3 id={`k9s-${g.status}`} className="flex items-center gap-1.5 kg-text-small font-medium text-content">
                {STATUS_ICON[g.status]}
                {t(`extensionsEditor.k9s.status.${g.status}`, { count: g.entries.length })}
              </h3>
              <ul className="mt-1.5 divide-y divide-border/60 rounded-md border border-border">
                {g.entries.map((e) => (
                  <li key={`${e.source}:${e.name}`} className="space-y-1 px-3 py-2">
                    <p className="kg-text-small">
                      <span className="font-medium text-content">{e.name}</span>{" "}
                      <span className="font-mono text-content-tertiary">{e.source}</span>
                    </p>
                    {(e.notes ?? []).map((n) => <p key={n} className="kg-text-small text-content-secondary">{n}</p>)}
                    {e.result && <pre className="whitespace-pre-wrap break-words rounded bg-surface-inset px-2 py-1.5 font-mono kg-text-small text-content-secondary">{e.result}</pre>}
                  </li>
                ))}
              </ul>
            </section>
          ))}
          </div>
          <p className="kg-text-small text-content-tertiary">{t("extensionsEditor.k9s.backupNote")}</p>
        </div>
      )}
      <Dialog.Footer>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" onClick={() => void write()} disabled={!data?.dir || adding === 0 || save.isPending} iconLeft={save.isPending ? <Loader2 className="size-3.5 animate-spin" /> : undefined}>
          {t("extensionsEditor.k9s.write", { count: adding })}
        </Button>
      </Dialog.Footer>
    </Dialog>
  );
}
