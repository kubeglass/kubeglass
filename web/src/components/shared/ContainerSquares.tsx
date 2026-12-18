// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A pod's ready count ("1/2") and a small square per container beside it,
 * in spec order: the init containers first and set apart while they
 * matter, then the others, then any debug containers, set apart too and
 * not in the count. Each square is colored by the container's state; the
 * ones in trouble (CrashLoopBackOff, an exit with an error) carry a cross
 * as well, so the color isn't all that tells them apart. A pod with many
 * containers shows a few squares and "+n", keeping those in trouble.
 *
 * Hovering or focusing it lists every container with its state, reason
 * and restarts; a screen reader reads it as one sentence ("2 of 3 ready;
 * sidecar: CrashLoopBackOff, 14 restarts"). In a list, a click on it
 * opens the row, as a click anywhere else on the row does.
 */
import { Fragment, memo, type MouseEvent as ReactMouseEvent, useMemo } from "react";

import { Tooltip } from "@/components/ui/Tooltip";
import { t } from "@/i18n";
import {
  capSquares,
  containersLabel,
  type ContainerSquare,
  type ContainerState,
  containerStateText,
  exitText,
  GROUPS,
  type PodContainers,
  podContainers,
  type PodWithDebug,
  worstState,
} from "@/lib/pod-containers";
import { cn } from "@/lib/utils";

/** Squares shown before the rest become "+n", for a count of three characters ("1/2") and no init containers. */
export const MAX_SQUARES = 4;

const FILL: Partial<Record<ContainerState, string>> = {
  ready: "fill-status-success",
  notReady: "fill-status-warning",
  running: "fill-status-info",
  error: "fill-status-error",
  failed: "fill-status-error",
  done: "fill-content-tertiary",
  stopped: "fill-content-tertiary",
};

/** Not started: an outline, in the color of what it is waiting for. */
const OUTLINE: Partial<Record<ContainerState, string>> = {
  waiting: "stroke-status-info",
  unknown: "stroke-content-tertiary",
};

const MORE_TONE: Partial<Record<ContainerState, string>> = {
  error: "text-status-error",
  failed: "text-status-error",
  notReady: "text-status-warning",
  waiting: "text-status-info",
  running: "text-status-info",
};

/** One container's square. */
export function Square({ state, className }: { state: ContainerState; className?: string }) {
  const outline = OUTLINE[state];
  return (
    <svg viewBox="0 0 8 8" className={cn("size-2 shrink-0", className)} aria-hidden="true" focusable="false" data-state={state}>
      {outline
        ? <rect x="0.75" y="0.75" width="6.5" height="6.5" rx="1.25" strokeWidth="1.5" className={cn("fill-none", outline)} />
        : <rect width="8" height="8" rx="1.5" className={FILL[state]} />}
      {(state === "error" || state === "failed") && (
        <path d="M2.4 2.4l3.2 3.2M5.6 2.4L2.4 5.6" strokeWidth="1.3" strokeLinecap="round" className="stroke-surface-elevated" />
      )}
    </svg>
  );
}

function ContainerLine({ c }: { c: ContainerSquare }) {
  return (
    <li className="flex items-baseline gap-2">
      <Square state={c.state} className="translate-y-px" />
      <span className="min-w-0">
        <span className="font-mono text-content">{c.name}</span>
        {c.role === "sidecar" && <span className="text-content-tertiary"> {t("containersCard.role.sidecar")}</span>}
        <span className="text-content-secondary"> · {containerStateText(c)}</span>
        {c.restarts > 0 && <span className="text-content-secondary"> · {t("containersCard.restarts", { count: c.restarts })}</span>}
        {c.lastExit && c.restarts > 0 && (
          <span className="text-content-tertiary"> · {t("containersCard.lastExit")} {exitText(c.lastExit.reason, c.lastExit.exitCode)}</span>
        )}
      </span>
    </li>
  );
}

const GROUP_TITLE: Record<(typeof GROUPS)[number], string> = {
  init: "podContainers.init",
  main: "containersCard.title",
  debug: "podContainers.debug",
};

/** Every container the squares stand for, in the tooltip; each group under its name when there are several. */
function ContainerList({ containers }: { containers: PodContainers }) {
  const groups = GROUPS.filter((g) => containers[g].length > 0);
  return (
    <div className="space-y-1.5 whitespace-normal">
      {groups.map((g) => (
        <div key={g} className="space-y-0.5">
          {groups.length > 1 && <p className="font-medium text-content-tertiary">{t(GROUP_TITLE[g])}</p>}
          <ul className="space-y-0.5">{containers[g].map((c) => <ContainerLine key={c.name} c={c} />)}</ul>
        </div>
      ))}
    </div>
  );
}

/**
 * A click on the squares does what a click on their row does: the list's
 * row opens through the link on its name, which lies over the row. The
 * squares sit above it, for the tooltip, so they hand it the click, with
 * the keys held and the button (the middle one opens a new tab).
 */
function passToRow(e: ReactMouseEvent<HTMLElement>) {
  if (e.type === "auxclick" && e.button !== 1) return;
  const row = e.currentTarget.closest("[role=row]");
  const link = row?.querySelector<HTMLAnchorElement>("a[data-row-link]:not([data-row-link-under])") ?? row?.querySelector<HTMLAnchorElement>("a[data-row-link]");
  if (!link) return;
  e.stopPropagation();
  const click = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    button: e.button,
    buttons: e.buttons,
    detail: e.detail,
    clientX: e.clientX,
    clientY: e.clientY,
    screenX: e.screenX,
    screenY: e.screenY,
    metaKey: e.metaKey,
    ctrlKey: e.ctrlKey,
    shiftKey: e.shiftKey,
    altKey: e.altKey,
  });
  if (!link.dispatchEvent(click)) e.preventDefault();
}

export const ContainerSquares = memo(function ContainerSquares({ pod, text, settled = false, max = MAX_SQUARES, className }: {
  pod: PodWithDebug;
  /** "1/2": ready containers and containers, as the list sorts and searches them. */
  text: string;
  /** A pod that has finished: its count is short of nothing, so it isn't amber. */
  settled?: boolean;
  max?: number;
  className?: string;
}) {
  const containers = useMemo(() => podContainers(pod), [pod]);
  const [ready = 0, total = 0] = text.split("/").map(Number);
  // What fits beside the count in the list's column: a square fewer for
  // each line between the groups, and one for each figure past three ("10/12").
  const dividers = Math.max(0, GROUPS.filter((g) => containers[g].length > 0).length - 1);
  const shown = capSquares(containers, Math.max(1, max - dividers - Math.max(0, text.length - 3)));
  const shownGroups = GROUPS.filter((g) => shown[g].length > 0);
  const more = worstState(shown.hidden);
  const label = containersLabel(containers, ready, total);
  const count = GROUPS.reduce((n, g) => n + containers[g].length, 0);
  return (
    <Tooltip content={count > 0 ? <ContainerList containers={containers} /> : undefined} placement="bottom" maxWidth={420} className={cn("min-w-0 max-w-full align-middle", className)}>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex, jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- it takes focus so the keyboard can open the list of containers, as the pointer does (WCAG 2.1.1); a click on it opens its row, as Enter on the row does */}
      <span role="img" tabIndex={0} aria-label={label} className="inline-flex min-w-0 items-center gap-1.5 rounded-sm" onClick={passToRow} onAuxClick={passToRow}>
        <span className={cn("tabular-nums", settled ? "text-content-secondary" : ready < total && "text-status-warning")}>{text}</span>
        {count > 0 && (
          <span className="flex items-center gap-0.5">
            {shownGroups.map((g, i) => (
              <Fragment key={g}>
                {i > 0 && <span className="mx-0.5 h-2.5 w-px bg-border-secondary" />}
                {shown[g].map((c) => <Square key={c.name} state={c.state} />)}
              </Fragment>
            ))}
            {more && <span className={cn("ml-0.5 text-xs tabular-nums", MORE_TONE[more] ?? "text-content-tertiary")}>{t("podContainers.more", { count: shown.hidden.length })}</span>}
          </span>
        )}
      </span>
    </Tooltip>
  );
});
