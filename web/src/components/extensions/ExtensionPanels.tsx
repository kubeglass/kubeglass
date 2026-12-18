// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The extensions file's panels on an object's page: a page of another site
 * in a sandboxed iframe (a Grafana d-solo panel for this Deployment), or a
 * table of the object's fields. An iframe shows only an origin the file
 * allows, which the server's Content-Security-Policy frames too.
 */
import { ExternalLink, RotateCw } from "lucide-react";
import { memo, useMemo, useSyncExternalStore } from "react";

import { MetaRow } from "@/components/detail/shared";
import { actionObject, type ObjectLike, objectScene } from "@/components/resource-list/runExtensionAction";
import { Button } from "@/components/ui";
import { useExtensions } from "@/hooks/useExtensions";
import { t } from "@/i18n";
import type { KindDef } from "@/kinds/types";
import { isDemoMode } from "@/lib/api";
import { DEFAULT_PANEL_HEIGHT, type ExtensionPanel, fieldAt, fieldText, panelsFor, panelSource } from "@/lib/extensions";
import { useAppStore } from "@/stores/appStore";

/**
 * What a framed page may do: run its scripts as its own origin (Grafana
 * needs its cookies) and open links in new tabs. It can't navigate this
 * page, submit forms, or reach into KubeGlass, whose origin it never has.
 */
const SANDBOX = "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox";

export const ExtensionPanels = memo(function ExtensionPanels({ kind, obj }: { kind: KindDef; obj: ObjectLike }) {
  const { data: ext } = useExtensions();
  const context = useAppStore((s) => s.currentContext);
  const panels = useMemo(() => panelsFor(ext, kind, objectScene(kind, obj, context)), [ext, kind, obj, context]);
  if (panels.length === 0) return null;
  return panels.map((p, i) => (
    <section key={`${i}:${p.name}`} className="kg-card-flat space-y-3 p-4" aria-label={p.name} data-extension-panel>
      {p.iframe ? (
        <FramePanel panel={p} kind={kind} obj={obj} context={context} allowed={ext?.allowedOrigins ?? []} />
      ) : (
        <>
          <h2 className="kg-section-title">{p.name}</h2>
          <dl className="text-sm">
            {(p.fields ?? []).map((f) => {
              const text = fieldText(fieldAt(obj, f.path));
              return <MetaRow key={f.name} label={f.name} mono={!!text}>{text || "–"}</MetaRow>;
            })}
          </dl>
        </>
      )}
    </section>
  ));
});

function FramePanel({ panel, kind, obj, context, allowed }: { panel: ExtensionPanel; kind: KindDef; obj: ObjectLike; context: string; allowed: readonly string[] }) {
  const source = useMemo(() => panelSource(panel, actionObject(kind, obj), context, allowed, window.location.origin), [panel, kind, obj, context, allowed]);
  const blocked = usePolicyBlocked("url" in source ? source.origin : undefined);
  const height = panel.height || DEFAULT_PANEL_HEIGHT;
  const url = "url" in source ? source.url : undefined;

  let body: React.ReactNode;
  if (!("url" in source)) {
    body = <PanelNote>{source.refused === "address" ? t("extensions.panel.badAddress") : source.refused === "self" ? t("extensions.panel.self") : t("extensions.panel.notAllowed", { origin: source.origin ?? "" })}</PanelNote>;
  } else if (isDemoMode()) {
    body = <PanelNote height={height}>{t("extensions.panel.demo", { origin: source.origin })}</PanelNote>;
  } else if (blocked) {
    body = (
      <PanelNote height={height}>
        <span className="block">{t("extensions.panel.blocked", { origin: source.origin })}</span>
        <Button size="xs" className="mt-2" iconLeft={<RotateCw className="size-3.5" />} onClick={() => window.location.reload()}>{t("extensions.panel.reload")}</Button>
      </PanelNote>
    );
  } else {
    body = (
      <iframe
        src={source.url}
        title={panel.name}
        sandbox={SANDBOX}
        referrerPolicy="no-referrer"
        loading="lazy"
        className="block w-full rounded-md border border-border bg-surface"
        style={{ height }}
      />
    );
  }

  return (
    <>
      <div className="flex items-center gap-2">
        <h2 className="kg-section-title min-w-0 flex-1 truncate">{panel.name}</h2>
        {url && (
          <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex shrink-0 items-center gap-1 text-xs text-content-link hover:underline">
            {t("extensions.panel.open")}
            <ExternalLink className="size-3.5" aria-hidden />
            <span className="sr-only">{t("extensions.newTab")}</span>
          </a>
        )}
      </div>
      {body}
    </>
  );
}

function PanelNote({ children, height }: { children: React.ReactNode; height?: number }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-md border border-dashed border-border bg-surface-inset px-4 py-6 text-center text-xs text-content-secondary" style={height ? { minHeight: Math.min(height, 200) } : undefined}>
      {children}
    </div>
  );
}

/** Origins the page's Content-Security-Policy refused to frame since it loaded. */
const blockedOrigins = new Set<string>();
const listeners = new Set<() => void>();

if (typeof document !== "undefined") {
  // Listening from the start catches a refusal before any panel's effect has run.
  document.addEventListener("securitypolicyviolation", (e) => {
    const directive = e.effectiveDirective || e.violatedDirective;
    if (directive !== "frame-src" && directive !== "child-src") return;
    try {
      blockedOrigins.add(new URL(e.blockedURI).origin);
    } catch {
      return;
    }
    for (const l of listeners) l();
  });
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/**
 * Whether the page's Content-Security-Policy refused to frame origin: the
 * server sends the allowed origins with the page, so one added since needs
 * a reload.
 */
function usePolicyBlocked(origin: string | undefined): boolean {
  return useSyncExternalStore(subscribe, () => !!origin && blockedOrigins.has(origin), () => false);
}
