// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A release's values: the user-supplied ones or all computed, of any
 * revision, or what differs between two revisions.
 */
import { FileJson, Loader2 } from "lucide-react";
import { lazy, Suspense, useId, useState } from "react";

import { ViewSwitch } from "@/components/ui";
import { InlineError } from "@/components/ui/InlineError";
import { useHelmReleaseValues } from "@/hooks/kube-query";
import { t } from "@/i18n";
import { valuesYaml } from "@/lib/helm-values";
import type { HelmRelease, HelmReleaseHistory } from "@/types/kubernetes";

import { helmErrorMessage } from "./operations";
import { TextPane } from "./TextPane";
import { ValuesChanges } from "./ValuesChanges";

const ResourceDiffViewer = lazy(() => import("@/components/resources/ResourceDiffViewer").then((m) => ({ default: m.ResourceDiffViewer })));

export function ReleaseValues({ release, history }: { release: HelmRelease; history: readonly HelmReleaseHistory[] | undefined }) {
  const ids = { revision: useId(), compare: useId() };
  const [kind, setKind] = useState<"user" | "all">("user");
  const [picked, setRevision] = useState<number | null>(null);
  const [compare, setCompare] = useState(0);
  const revision = picked ?? release.revision;
  const all = kind === "all";
  // The current revision is asked for without a number, so it shares the cache with the rest of the page.
  const asked = (rev: number) => (rev === release.revision ? 0 : rev);
  const values = useHelmReleaseValues(release.namespace, release.name, { all, revision: asked(revision) });
  const other = useHelmReleaseValues(release.namespace, release.name, { all, revision: asked(compare), enabled: compare > 0 });
  const revisions = history ? history.map((h) => h.revision).sort((a, b) => b - a) : [release.revision];
  const label = (rev: number) => (rev === release.revision ? t("helmValues.revisionCurrent", { revision: rev }) : t("helmValues.revision", { revision: rev }));
  // Both revisions' own values, not the ones kept on screen while another loads:
  // until then they would compare as the same, or as everything added.
  const compared = !!values.data && !!other.data && !values.isPlaceholderData && !other.isPlaceholderData;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <ViewSwitch
          label={t("helmValues.kind")}
          value={kind}
          onChange={setKind}
          options={[
            { value: "user", label: t("helmValues.userSupplied") },
            { value: "all", label: t("helmValues.computed") },
          ]}
        />
        <label htmlFor={ids.revision} className="flex flex-col gap-1 text-xs text-content-secondary">
          {t("helm.revision")}
          <select id={ids.revision} className="kg-select h-8 py-0 text-xs pointer-coarse:h-11" value={revision}
            onChange={(e) => { const r = Number(e.target.value); setRevision(r); if (r === compare) setCompare(0); }}>
            {revisions.map((r) => <option key={r} value={r}>{label(r)}</option>)}
          </select>
        </label>
        <label htmlFor={ids.compare} className="flex flex-col gap-1 text-xs text-content-secondary">
          {t("helmValues.compareWith")}
          <select id={ids.compare} className="kg-select h-8 py-0 text-xs pointer-coarse:h-11" value={compare} onChange={(e) => setCompare(Number(e.target.value))}>
            <option value={0}>{t("helmValues.noComparison")}</option>
            {revisions.filter((r) => r !== revision).map((r) => <option key={r} value={r}>{label(r)}</option>)}
          </select>
        </label>
        {(values.isFetching || other.isFetching) && <Loader2 className="mb-2 size-4 animate-spin text-content-tertiary" aria-label={t("helm.loading")} />}
      </div>
      <p className="text-xs text-content-tertiary">{all ? t("helmValues.computedHint") : t("helmValues.userSuppliedHint")}</p>

      {values.error && <InlineError message={t("helmValues.failed")} detail={helmErrorMessage(values.error)} />}
      {compare > 0 ? (
        other.error ? <InlineError message={t("helmValues.failed")} detail={helmErrorMessage(other.error)} /> : (
          <div className="space-y-3">
            <div className="kg-card">
              {compared ? (
                <ValuesChanges
                  before={other.data ?? {}}
                  after={values.data ?? {}}
                  label={t("helmValues.changesBetween", { from: compare, to: revision })}
                  empty={t("helmValues.same", { from: compare, to: revision })}
                />
              ) : (
                <p role="status" className="text-xs text-content-tertiary">{t("helm.loading")}</p>
              )}
            </div>
            <Suspense fallback={<Loader2 className="size-4 animate-spin text-content-tertiary" aria-label={t("helm.loading")} />}>
              <ResourceDiffViewer
                leftYaml={valuesYaml(other.data)}
                rightYaml={valuesYaml(values.data)}
                leftLabel={label(compare)}
                rightLabel={label(revision)}
                loading={!compared}
                className="h-[28rem]"
              />
            </Suspense>
          </div>
        )
      ) : (
        !values.error && (
          <TextPane
            text={valuesYaml(values.data)}
            label={t("helm.values")}
            searchable={{ label: t("helm.searchValues2"), placeholder: t("helm.searchValues") }}
            copyLabel={t("helm.copyValuesToClipboard")}
            emptyIcon={FileJson}
            emptyText={values.isLoading ? t("helm.loading") : t("helm.defaultValuesOnly")}
          />
        )
      )}
    </div>
  );
}
