// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A chart version, picked from the repository's list (newest stable
 * first, pre-releases behind a checkbox), or typed when the list can't be
 * had.
 */
import { useId, useState } from "react";

import { Checkbox } from "@/components/ui";
import type { ChartVersion } from "@/hooks/operations/useHelmCharts";
import { t } from "@/i18n";

/** The version an install or upgrade starts at: the newest stable, else the newest. */
export function defaultChartVersion(versions: readonly ChartVersion[] | undefined): string {
  return versions?.find((v) => !v.prerelease)?.version ?? versions?.[0]?.version ?? "";
}

export function ChartVersionSelect({ versions, loading, error, value, onChange, installed }: {
  versions: readonly ChartVersion[] | undefined;
  loading?: boolean;
  /** Why the versions couldn't be listed; the version is typed instead. */
  error?: string;
  value: string;
  onChange: (v: string) => void;
  /** The release's version, marked in the list. */
  installed?: string;
}) {
  const id = useId();
  const [showPre, setShowPre] = useState(false);
  const hasPre = !!versions?.some((v) => v.prerelease);
  const shown = (versions ?? []).filter((v) => showPre || !v.prerelease || v.version === value);
  const selectedApp = versions?.find((v) => v.version === value)?.appVersion;

  if (error || (!loading && versions && versions.length === 0)) {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={id} className="text-xs font-medium text-content-secondary">{t("helmUpgrade.version")}</label>
        <input
          id={id}
          className="kg-input h-8 py-0 font-mono text-xs pointer-coarse:h-11"
          value={value}
          placeholder={t("helmUpgrade.latest")}
          onChange={(e) => onChange(e.target.value.trim())}
          spellCheck={false}
          autoCapitalize="none"
          aria-describedby={`${id}-hint`}
        />
        <p id={`${id}-hint`} className="text-xs text-content-tertiary">{error ? t("helmVersions.cantList", { error }) : t("helmVersions.none")}</p>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-content-secondary">{t("helmUpgrade.version")}</label>
      <select
        id={id}
        className="kg-select h-8 py-0 font-mono text-xs pointer-coarse:h-11"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={loading}
        aria-busy={loading || undefined}
      >
        {loading && <option value={value}>{value || t("helmVersions.loading")}</option>}
        {!loading && shown.map((v) => (
          <option key={v.version} value={v.version}>{versionLabel(v, installed)}</option>
        ))}
      </select>
      {/* The app version sits under the select, so the select itself only needs room for the chart's. */}
      {selectedApp && <p className="text-xs text-content-tertiary">{t("helmVersions.app", { app: selectedApp })}</p>}
      {hasPre && (
        <Checkbox checked={showPre} onChange={setShowPre} label={t("helmVersions.showPrereleases")} wrapperClassName="text-xs text-content-secondary" />
      )}
    </div>
  );
}

/** "6.15.0 · installed": short enough for the closed select; the app version is shown under it. */
export function versionLabel(v: ChartVersion, installed?: string): string {
  const parts = [v.version];
  if (installed && v.version.replace(/^v/, "") === installed.replace(/^v/, "")) parts.push(t("helmVersions.installed"));
  if (v.prerelease) parts.push(t("helmVersions.prerelease"));
  if (v.deprecated) parts.push(t("helmVersions.deprecated"));
  return parts.join(" · ");
}
