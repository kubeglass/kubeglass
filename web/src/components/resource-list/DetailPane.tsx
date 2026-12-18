// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * An object beside its list on wide screens: the detail page in a pane, so
 * j and k move through the list while the pane follows. The splitter
 * between them drags, takes the arrow keys, and the pane's width button
 * steps through three widths for those who can't drag.
 */
import { Loader2 } from "lucide-react";
import { memo, type PointerEvent as ReactPointerEvent, Suspense, useCallback, useRef, useState } from "react";

import { t } from "@/i18n";
import { detailRoute, objectHref } from "@/kinds/paths";
import type { KindDef } from "@/kinds/types";
import { appStorage } from "@/lib/app-storage";
import { resourceDetailPage } from "@/pages/routes";

const ResourceDetailPage = resourceDetailPage.Page;

const MIN = 30;
const MAX = 70;
const DEFAULT = 46;
/** The widths the width button steps through, in percent of the page. */
const PANE_STEPS = [40, 55, 70];
const KEY = "kg.detailPaneWidth";

function savedWidth(): number {
  const n = Number(appStorage.getItem(KEY));
  return n >= MIN && n <= MAX ? n : DEFAULT;
}

/** The pane's width in percent, saved for next time. */
export function usePaneWidth(): [number, (w: number) => void] {
  const [width, setWidth] = useState(savedWidth);
  const set = useCallback((w: number) => {
    const clamped = Math.round(Math.min(MAX, Math.max(MIN, w)));
    setWidth(clamped);
    appStorage.setItem(KEY, String(clamped));
  }, []);
  return [width, set];
}

export const PaneSplitter = memo(function PaneSplitter({ width, onWidth, container }: {
  width: number;
  onWidth: (w: number) => void;
  /** The element the pane and the list share, for turning pointer positions into a width. */
  container: React.RefObject<HTMLElement | null>;
}) {
  const dragging = useRef(false);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragging.current = true;
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const box = container.current?.getBoundingClientRect();
    if (!dragging.current || !box) return;
    onWidth(((box.right - e.clientX) / box.width) * 100);
  };
  const stop = () => { dragging.current = false; };
  /* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex -- a focusable separator with a value is ARIA's window splitter, which the keyboard moves */
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("resourceList.paneResize")}
      aria-valuemin={MIN}
      aria-valuemax={MAX}
      aria-valuenow={width}
      tabIndex={0}
      className="group relative mx-1 w-2 shrink-0 cursor-col-resize touch-none focus-visible:outline-none"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={stop}
      onPointerCancel={stop}
      onDoubleClick={() => onWidth(DEFAULT)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 10 : 2;
        if (e.key === "ArrowLeft") onWidth(width + step);
        else if (e.key === "ArrowRight") onWidth(width - step);
        else if (e.key === "Home") onWidth(MAX);
        else if (e.key === "End") onWidth(MIN);
        else return;
        e.preventDefault();
      }}
    >
      <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border group-hover:bg-accent group-focus-visible:w-0.5 group-focus-visible:bg-border-focus" />
    </div>
  );
  /* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */
});

export const DetailPane = memo(function DetailPane({ kind, namespace, name, width, onWidth, onClose, tabParam }: {
  kind: KindDef;
  namespace?: string;
  name: string;
  width: number;
  onWidth: (w: number) => void;
  onClose: () => void;
  /** The address parameter for the object's tabs, when the page around the pane uses ?tab= itself. */
  tabParam?: string;
}) {
  // The next of the three widths, for the width button.
  const widen = useCallback(() => onWidth(PANE_STEPS.find((s) => s > width + 1) ?? PANE_STEPS[0]!), [width, onWidth]);
  return (
    <aside
      data-detail-pane=""
      className="min-h-0 shrink-0 overflow-y-auto overscroll-contain pb-6 pl-2"
      style={{ width: `${width}%` }}
      aria-label={t("resourceList.paneLabel", { kind: kind.kind, name })}
    >
      <Suspense fallback={<Loader2 className="mx-auto mt-10 size-5 animate-spin text-content-tertiary" aria-label={t("common.loading")} />}>
        <ResourceDetailPage
          key={`${namespace ?? ""}/${name}`}
          route={detailRoute(kind, namespace, name)}
          pane={{ onClose, widen, fullHref: objectHref(kind, namespace, name), tabParam }}
        />
      </Suspense>
    </aside>
  );
});
