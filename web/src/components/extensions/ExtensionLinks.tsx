// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The extensions file's links, as a section of the sidebar. Each opens in a new tab. */
import { ArrowUpRight } from "lucide-react";
import { memo, useMemo } from "react";

import { useExtensions, usePageScene } from "@/hooks/useExtensions";
import { t } from "@/i18n";
import { LINK_ICONS, linksFor, linkUrl } from "@/lib/extensions";
import { cn } from "@/lib/utils";

export const ExtensionLinks = memo(function ExtensionLinks({ narrow }: { narrow: boolean }) {
  const { data: ext } = useExtensions();
  const scene = usePageScene();
  const links = useMemo(
    () => linksFor(ext, scene).flatMap((l) => {
      const href = linkUrl(l, scene.context, scene.namespace ?? "");
      return href ? [{ ...l, href }] : [];
    }),
    [ext, scene],
  );
  if (links.length === 0) return null;
  return (
    <div className="space-y-0.5" data-extension-links>
      {narrow ? <div className="mx-2 mb-2 h-px bg-border" aria-hidden="true" /> : <div className="px-2 pb-1 text-xs font-medium text-content-tertiary">{t("extensions.links.title")}</div>}
      {links.map((l, i) => {
        const Icon = LINK_ICONS[l.icon ?? "link"] ?? LINK_ICONS.link!;
        return (
          <a
            key={`${i}:${l.label}`}
            href={l.href}
            target="_blank"
            rel="noopener noreferrer"
            title={narrow ? l.label : l.href}
            aria-label={narrow ? `${l.label}, ${t("extensions.newTab")}` : undefined}
            className={cn(
              "group flex h-8 items-center gap-2.5 rounded-md px-2 kg-text-body font-medium text-content-secondary transition-colors hover:bg-surface-inset hover:text-content",
              narrow && "justify-center px-0",
            )}
          >
            <Icon className="h-4 w-4 shrink-0 text-content-tertiary group-hover:text-content-secondary" aria-hidden="true" />
            {!narrow && (
              <>
                <span className="min-w-0 flex-1 truncate">{l.label}</span>
                <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-content-tertiary" aria-hidden="true" />
                <span className="sr-only">{t("extensions.newTab")}</span>
              </>
            )}
          </a>
        );
      })}
    </div>
  );
});
