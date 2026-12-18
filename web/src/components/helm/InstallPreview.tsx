// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** What a dry run of an install would make: its objects and hooks, the full YAML, the notes and the values. */
import { type Ref, useMemo, useState } from "react";

import { ViewSwitch } from "@/components/ui";
import { t } from "@/i18n";
import { helmObjects } from "@/lib/helm-manifest";
import { valuesYaml } from "@/lib/helm-values";

import { DryRunVerdict } from "./DryRunVerdict";
import { ManifestObjects } from "./ManifestObjects";
import type { HelmRunResult } from "./operations";
import { ValuesEditor } from "./ValuesEditor";

type View = "objects" | "yaml" | "notes" | "values";

/** The objects of a dry run, its hooks after them, and all as one YAML stream. */
export function dryRunObjects(result: HelmRunResult) {
  const objects = helmObjects(result.manifest ?? "");
  const hooks = (result.hooks ?? []).flatMap((h) => helmObjects(h.manifest, h.events).map((o) => ({ ...o, source: o.source ?? h.path })));
  const yaml = [result.manifest?.trim(), ...(result.hooks ?? []).map((h) => h.manifest.trim())].filter(Boolean).join("\n---\n");
  return { objects, hooks, yaml };
}

/**
 * verdictRef gets the verdict, which the dialog focuses when a dry run
 * ends; a new runKey makes it a new element, which focus reads out.
 */
export function InstallPreview({ result, stale, namespace, verdictRef, runKey }: { result: HelmRunResult; stale: boolean; namespace: string; verdictRef?: Ref<HTMLDivElement>; runKey?: string }) {
  const [view, setView] = useState<View>("objects");
  const { objects, hooks, yaml } = useMemo(() => dryRunObjects(result), [result]);
  const config = useMemo(() => valuesYaml(result.config), [result.config]);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-2 border-b border-border px-4 py-3">
        <div key={runKey} ref={verdictRef} tabIndex={-1} className="rounded-lg">
          <DryRunVerdict
            check={result.check}
            action="install"
            namespace={namespace}
            accepted={hooks.length > 0
              ? t("helmInstall.dryRunPassedHooks", {
                count: objects.length,
                chart: result.release?.chart ?? "",
                hooks: t("helmInstall.hookObjects", { count: hooks.length, events: [...new Set((result.hooks ?? []).flatMap((h) => h.events ?? []))].join(", ") }),
              })
              : t("helmInstall.dryRunPassed", { count: objects.length, chart: result.release?.chart ?? "" })}
          />
        </div>
        {stale && <p className="rounded-md bg-status-warning-muted px-2 py-1 text-xs text-content">{t("helmInstall.stale")}</p>}
        <ViewSwitch
          label={t("helmInstall.dryRunViews")}
          value={view}
          onChange={setView}
          options={[
            { value: "objects", label: t("helmInstall.objects", { count: objects.length + hooks.length }) },
            { value: "yaml", label: t("helmInstall.yaml") },
            { value: "notes", label: t("helm.notes") },
            { value: "values", label: t("helmInstall.valuesSent") },
          ]}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {view === "objects" && <ManifestObjects objects={[...objects, ...hooks]} label={t("helmInstall.objectsLabel")} />}
        {view === "yaml" && <ValuesEditor value={yaml} readOnly validate={false} label={t("helmInstall.yaml")} />}
        {view === "notes" && (
          result.notes?.trim()
            ? <pre className="whitespace-pre-wrap break-words p-4 font-mono text-xs text-content-secondary">{result.notes}</pre>
            : <p className="p-4 text-sm text-content-tertiary">{t("helm.noReleaseNotesAvailable")}</p>
        )}
        {view === "values" && (
          config
            ? <ValuesEditor value={config} readOnly label={t("helmInstall.valuesSent")} />
            : <p className="p-4 text-sm text-content-tertiary">{t("helmInstall.defaultsOnly")}</p>
        )}
      </div>
    </div>
  );
}
