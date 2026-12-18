// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A cluster's production and read-only marks as tags by its name, and the
 * picker for its color. Settings › Clusters sets them, with the rest of the
 * cluster's settings.
 */
import { Check, Eye, ShieldAlert } from "lucide-react";

import { t } from "@/i18n";
import { CLUSTER_COLORS, clusterColorName, swatch } from "@/lib/cluster-colors";
import { useClusterMarks } from "@/lib/cluster-marks";
import { cn } from "@/lib/utils";
import { selectResolvedTheme, useAppStore } from "@/stores/appStore";

const TAG = "inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-[0.6875rem] leading-4";

export function ClusterMarkTags({ name }: { name: string }) {
  const { production, readOnly } = useClusterMarks(name);
  return (
    <>
      {production && (
        <span className={`${TAG} border border-border-secondary font-medium text-content`}>
          <ShieldAlert className="size-3" aria-hidden />
          {t("clusterMarks.production")}
        </span>
      )}
      {production && readOnly && " "}
      {readOnly && (
        <span className={`${TAG} border border-border text-content-secondary`}>
          <Eye className="size-3" aria-hidden />
          {t("clusterMarks.readOnly")}
        </span>
      )}
    </>
  );
}

/** The cluster's color, as a row of swatches; the one the name picked is chosen until the user picks. */
export function ClusterColorPicker({ name }: { name: string }) {
  const chosen = useAppStore((s) => s.clusterMarks?.[name]?.color);
  const setClusterMark = useAppStore((s) => s.setClusterMark);
  const dark = useAppStore(selectResolvedTheme) === "dark";
  const current = clusterColorName(name, chosen);
  return (
    <div role="radiogroup" aria-label={t("clusterMarks.colorOf", { name })} className="flex flex-wrap gap-1.5">
      {CLUSTER_COLORS.map((c) => {
        const { border } = swatch(c, dark);
        const on = c === current;
        return (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={t(`clusterMarks.colors.${c}`)}
            title={t(`clusterMarks.colors.${c}`)}
            onClick={() => setClusterMark(name, { color: c })}
            className={cn(
              "grid size-6 place-items-center rounded-full ring-offset-2 ring-offset-surface transition-shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus",
              on && "ring-2 ring-content-secondary",
            )}
            style={{ background: border }}
          >
            {on && <Check className="size-3.5 text-white" strokeWidth={3} aria-hidden />}
          </button>
        );
      })}
    </div>
  );
}
