// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What changes between two versions of a release, an upgrade's dry run or
 * a revision to roll back to: which objects are added, changed or removed,
 * which values differ, and the full YAML diffs.
 */
import { Loader2 } from "lucide-react";
import { lazy, type ReactNode, Suspense, useId, useMemo, useState } from "react";

import { ViewSwitch } from "@/components/ui";
import { t } from "@/i18n";
import { manifestDiff } from "@/lib/helm-manifest";
import { type Values, valuesYaml } from "@/lib/helm-values";

import { ManifestObjects } from "./ManifestObjects";
import { ValuesChanges } from "./ValuesChanges";

const ResourceDiffViewer = lazy(() => import("@/components/resources/ResourceDiffViewer").then((m) => ({ default: m.ResourceDiffViewer })));

type View = "summary" | "manifest" | "values";

export function ReleaseDiff({ beforeManifest, afterManifest, beforeValues, afterValues, beforeLabel, afterLabel, namespace, header }: {
  /** The release's namespace, where objects that name none go. */
  namespace: string;
  beforeManifest: string;
  afterManifest: string;
  beforeValues: Values;
  afterValues: Values;
  beforeLabel: string;
  afterLabel: string;
  /** Above the views: the dry run's verdict, say. */
  header?: ReactNode;
}) {
  const [view, setView] = useState<View>("summary");
  const id = useId();
  const diff = useMemo(() => manifestDiff(beforeManifest, afterManifest, namespace), [beforeManifest, afterManifest, namespace]);
  const objects = useMemo(() => [
    ...diff.changed.map((o) => ({ ...o, change: "changed" as const })),
    ...diff.added.map((o) => ({ ...o, change: "added" as const })),
    ...diff.removed.map((o) => ({ ...o, change: "removed" as const })),
  ], [diff]);
  const fallback = <div className="flex h-full items-center justify-center"><Loader2 className="size-4 animate-spin text-content-tertiary" aria-label={t("helm.loading")} /></div>;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-2 border-b border-border px-4 py-3">
        {header}
        <ViewSwitch
          label={t("helmDiff.views")}
          value={view}
          onChange={setView}
          options={[
            { value: "summary", label: t("helmDiff.summary") },
            { value: "manifest", label: t("helmDiff.manifest") },
            { value: "values", label: t("helmDiff.values") },
          ]}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {view === "summary" && (
          <div className="divide-y divide-border">
            <section aria-labelledby={`${id}-objects`}>
              <h3 id={`${id}-objects`} className="px-4 pt-3 pb-1 text-xs font-semibold text-content">
                {t("helmDiff.objects", { changed: diff.changed.length, added: diff.added.length, removed: diff.removed.length, unchanged: diff.unchanged })}
              </h3>
              {objects.length > 0
                ? <ManifestObjects objects={objects} label={t("helmDiff.objectsLabel")} />
                : <p className="px-4 pb-3 text-xs text-content-tertiary">{t("helmDiff.noObjectChanges")}</p>}
            </section>
            <section aria-labelledby={`${id}-values`}>
              <h3 id={`${id}-values`} className="px-4 pt-3 pb-1 text-xs font-semibold text-content">{t("helmDiff.valuesTitle")}</h3>
              <ValuesChanges before={beforeValues} after={afterValues} label={t("helmDiff.valuesLabel")} empty={t("helmDiff.noValueChanges")} />
            </section>
          </div>
        )}
        {view === "manifest" && (
          <Suspense fallback={fallback}>
            <ResourceDiffViewer leftYaml={beforeManifest.trim()} rightYaml={afterManifest.trim()} leftLabel={beforeLabel} rightLabel={afterLabel} className="h-full min-h-[24rem] rounded-none border-0" />
          </Suspense>
        )}
        {view === "values" && (
          <Suspense fallback={fallback}>
            <ResourceDiffViewer leftYaml={valuesYaml(beforeValues)} rightYaml={valuesYaml(afterValues)} leftLabel={beforeLabel} rightLabel={afterLabel} className="h-full min-h-[24rem] rounded-none border-0" />
          </Suspense>
        )}
      </div>
    </div>
  );
}
