// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The objects a release has or would have, each with its template, hooks marked. */
import { t } from "@/i18n";
import type { HelmObject } from "@/lib/helm-manifest";
import { cn } from "@/lib/utils";

export type ObjectChange = "added" | "changed" | "removed";

const changeStyle: Record<ObjectChange, string> = {
  added: "bg-status-success-muted text-status-success",
  changed: "bg-status-warning-muted text-status-warning",
  removed: "bg-status-error-muted text-status-error",
};

export function ManifestObjects({ objects, label }: {
  objects: ReadonlyArray<HelmObject & { change?: ObjectChange }>;
  /** What the list is, for screen readers. */
  label: string;
}) {
  if (objects.length === 0) {
    return <p className="px-4 py-6 text-center text-sm text-content-tertiary">{t("helmManifest.noObjects")}</p>;
  }
  return (
    <ul className="divide-y divide-border" aria-label={label}>
      {objects.map((o) => (
        // On a phone: the kind and its badges, then the name, then the template, each on a line.
        <li key={`${o.hook ? "hook:" : ""}${o.key}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-4 py-2 text-xs">
          <span className="shrink-0 font-medium text-content-secondary sm:w-36">{o.kind || t("helmManifest.noKind")}</span>
          <span className="order-1 min-w-0 basis-full break-all font-mono text-content sm:order-none sm:basis-0 sm:flex-1">
            {o.namespace ? <span className="text-content-tertiary">{o.namespace}/</span> : null}
            {o.name}
          </span>
          {o.change && <span className={cn("kg-badge", changeStyle[o.change])}>{t(`helmManifest.${o.change}`)}</span>}
          {o.hook && <span className="kg-badge bg-accent-purple-muted text-accent-purple">{t("helmManifest.hook", { events: o.hook.join(", ") })}</span>}
          {o.source && <span className="order-2 basis-full truncate font-mono text-content-tertiary sm:order-none sm:basis-auto" title={o.source}>{o.source}</span>}
        </li>
      ))}
    </ul>
  );
}
