// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Hover preview card for Kubernetes resources - shows status, metadata, and quick actions. */
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  ArrowRight,
  Box,
  Clock,
  FileCode,
  Loader2,
  Tag,
} from "lucide-react";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";

import { useScopedHref } from "@/hooks/ui/useScopedHref";
import { t } from "@/i18n";
import { stateText } from "@/kinds/status";
import { apiClient } from "@/lib/api";
import { type PodLike, podStatus } from "@/lib/pod-status";
import { cn, formatAge, parseResourceStatus, pluralizeKind } from "@/lib/utils";

import { buildResourcePath } from "./DrillableLink";
interface ResourceHoverCardProps {
  /** The Kubernetes kind */
  kind: string;
  /** Resource name */
  name: string;
  /** Namespace (empty or "_" for cluster-scoped) */
  namespace?: string;
  /** Trigger element (the drillable link) */
  children: ReactNode;
  /** Disable the hover card (e.g. on touch devices) */
  disabled?: boolean;
  /** Classes for the element around the trigger. */
  className?: string;
}

interface ResourceSummary {
  metadata?: {
    name?: string;
    namespace?: string;
    creationTimestamp?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  status?: {
    phase?: string;
    replicas?: number;
    readyReplicas?: number;
    availableReplicas?: number;
    containerStatuses?: Array<{
      name: string;
      ready: boolean;
      restartCount: number;
      state?: { running?: unknown; waiting?: { reason?: string } };
    }>;
    conditions?: Array<{ type: string; status: string }>;
    loadBalancer?: { ingress?: Array<{ ip?: string; hostname?: string }> };
    [key: string]: unknown;
  };
  spec?: {
    replicas?: number;
    type?: string;
    clusterIP?: string;
    ports?: Array<{ port: number; targetPort?: number | string; protocol?: string }>;
    nodeName?: string;
    containers?: Array<{ name: string; image: string }>;
    [key: string]: unknown;
  };
}

const CLUSTER_SCOPED = new Set([
  "node", "namespace", "persistentvolume", "storageclass",
  "clusterrole", "clusterrolebinding",
]);

function getStatusInfo(kind: string, data: ResourceSummary): { label: string; style: ReturnType<typeof parseResourceStatus> } {
  let label = "Active";
  if (kind === "pod") label = data.status?.phase ?? "Unknown";
  else if (kind === "deployment") {
    const avail = data.status?.availableReplicas ?? 0;
    const desired = data.spec?.replicas ?? 0;
    label = avail >= desired ? "Available" : "Progressing";
  } else if (kind === "persistentvolumeclaim") label = data.status?.phase ?? "Unknown";
  else if (kind === "node") {
    const ready = data.status?.conditions?.find(c => c.type === "Ready");
    label = ready?.status === "True" ? "Ready" : "NotReady";
  }
  // In the words the lists use: Running reads as it does in the pod list.
  return { label: stateText(label), style: parseResourceStatus(label) };
}

function getKindSummary(kind: string, data: ResourceSummary): string[] {
  const lines: string[] = [];
  const k = kind.toLowerCase();

  if (k === "deployment" || k === "statefulset" || k === "daemonset") {
    const desired = data.spec?.replicas ?? 0;
    const ready = data.status?.readyReplicas ?? 0;
    lines.push(t("resourceHoverCard.replicasReady", { ready, desired }));
  }
  if (k === "pod") {
    const containers = data.status?.containerStatuses ?? [];
    const running = containers.filter(c => c.state?.running).length;
    lines.push(t("resourceHoverCard.containersRunning", { running, total: containers.length }));
    // As the pod list counts them: a native sidecar's too.
    const restarts = podStatus(data as PodLike).restarts;
    if (restarts > 0) lines.push(`${t("resourceHoverCard.n.restart", { count: restarts })}`);
    if (data.spec?.nodeName) lines.push(t("resourceHoverCard.node", { node: data.spec.nodeName }));
  }
  if (k === "service") {
    lines.push(t("resourceHoverCard.type", { type: data.spec?.type ?? "ClusterIP" }));
    if (data.spec?.clusterIP && data.spec.clusterIP !== "None") {
      lines.push(`IP: ${data.spec.clusterIP}`);
    }
    const ports = data.spec?.ports;
    if (ports && ports.length > 0) {
      lines.push(t("resourceHoverCard.ports", { ports: ports.map(p => `${p.port}/${p.protocol ?? "TCP"}`).join(", ") }));
    }
  }
  if (k === "node") {
    const conditions = data.status?.conditions ?? [];
    const pressure = conditions.filter(c => c.status === "True" && c.type !== "Ready");
    if (pressure.length > 0) {
      lines.push(t("resourceHoverCard.pressure", { conditions: pressure.map(c => c.type).join(", ") }));
    }
  }

  return lines;
}

const HOVER_DELAY = 150;
const HIDE_DELAY = 200;

/** Space between the card and its link, and between the card and the edge of the page. */
const GAP = 8;
/** Where the arrow sits from the link's left edge. */
const ARROW = 16;

interface Box { top: number; right: number; bottom: number; left: number }

/** Where the card goes in the window: below its link or above it, and where its arrow is from its left edge. */
export interface HoverCardPlace { below: boolean; top: number; left: number; arrow: number }

/**
 * Above the link when the card fits there inside area, else below it
 * when there is more room below; its left edge on the link's, moved in to
 * stay inside area, with the arrow still at the link.
 */
export function placeHoverCard(link: Box, card: { width: number; height: number }, area: Box): HoverCardPlace {
  const above = link.top - area.top;
  const below = above < card.height + GAP && area.bottom - link.bottom > above;
  const left = Math.max(area.left + GAP, Math.min(link.left, area.right - GAP - card.width));
  return {
    below,
    top: below ? link.bottom + GAP : link.top - GAP - card.height,
    left,
    arrow: Math.max(GAP, Math.min(link.left - left + ARROW, card.width - 2 * GAP - 4)),
  };
}

/**
 * The part of the window the page around el shows in: its outermost
 * scrolling box, which for a page is <main>, under the top bar and
 * banners. The card shows above the boxes inside it (a table that
 * scrolls sideways), so they don't cut it off.
 */
function pageArea(el: HTMLElement): Box {
  let area: Box = { top: 0, right: window.innerWidth, bottom: window.innerHeight, left: 0 };
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(p);
    if (!/auto|scroll/.test(overflowX + overflowY)) continue;
    const r = p.getBoundingClientRect();
    area = { top: Math.max(0, r.top), right: Math.min(window.innerWidth, r.right), bottom: Math.min(window.innerHeight, r.bottom), left: Math.max(0, r.left) };
  }
  return area;
}

/** What Tab stops at under root, in document order. */
function tabStops(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])")]
    .filter((el) => el.getClientRects().length > 0);
}

export const ResourceHoverCard = memo(function ResourceHoverCard({
  kind,
  name,
  namespace = "",
  children,
  disabled = false,
  className,
}: ResourceHoverCardProps) {
  const [isVisible, setIsVisible] = useState(false);
  const [place, setPlace] = useState<HoverCardPlace>({ below: false, top: 0, left: 0, arrow: ARROW });
  const showTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const scoped = useScopedHref();

  // Fetch resource data - uses React Query cache so warm data = instant
  const isCluster = CLUSTER_SCOPED.has(kind.toLowerCase());
  const ns = namespace || "_";
  const plural = pluralizeKind(kind);
  const apiPath = isCluster
    ? `/api/v1/${plural}/${encodeURIComponent(name)}`
    : `/api/v1/namespaces/${encodeURIComponent(ns)}/${plural}/${encodeURIComponent(name)}`;

  const { data, isLoading } = useQuery<ResourceSummary>({
    queryKey: ["resource-hover", kind, ns, name],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<{ data?: ResourceSummary }>(apiPath, { signal });
      return (res?.data ?? res) as ResourceSummary;
    },
    enabled: isVisible && !!name,
    staleTime: 30_000,
  });

  const clearTimers = useCallback(() => {
    if (showTimerRef.current) clearTimeout(showTimerRef.current);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
  }, []);

  const showCard = useCallback(() => {
    clearTimers();
    showTimerRef.current = setTimeout(() => setIsVisible(true), HOVER_DELAY);
  }, [clearTimers]);

  const hideCard = useCallback(() => {
    clearTimers();
    hideTimerRef.current = setTimeout(() => setIsVisible(false), HIDE_DELAY);
  }, [clearTimers]);

  const keepCard = useCallback(() => {
    clearTimers();
  }, [clearTimers]);

  // Close when the page under it scrolls or the window resizes, which move the link.
  useEffect(() => {
    if (!isVisible) return;
    const close = () => setIsVisible(false);
    window.addEventListener("scroll", close, { passive: true, capture: true });
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [isVisible]);

  // Escape closes it, and then doesn't leave the page as well (the page's
  // keys listen on window, after the document). The card is in the body,
  // so Tab goes through its buttons as if they followed the link: in from
  // the link, back to it with Shift+Tab, and on past it from the last one.
  useEffect(() => {
    if (!isVisible) return;
    const handleKey = (e: KeyboardEvent) => {
      const trigger = triggerRef.current;
      const card = cardRef.current;
      if (!trigger || !card || e.defaultPrevented) return;
      const link = tabStops(trigger).at(-1);
      if (e.key === "Escape") {
        e.preventDefault();
        // From one of its buttons, back to the link, which then doesn't open it again.
        if (card.contains(document.activeElement)) link?.focus();
        clearTimers();
        setIsVisible(false);
        return;
      }
      if (e.key !== "Tab") return;
      const buttons = tabStops(card);
      const target = e.target as Node;
      let next: HTMLElement | undefined;
      if (trigger.contains(target)) next = e.shiftKey ? undefined : buttons[0];
      else if (e.shiftKey && target === buttons[0]) next = link;
      else if (!e.shiftKey && target === buttons.at(-1)) {
        const page = tabStops(document).filter((el) => !card.contains(el));
        next = link ? page[page.indexOf(link) + 1] : undefined;
      }
      if (!next) return;
      e.preventDefault();
      next.focus();
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [isVisible, clearTimers]);

  // Cleanup timers on unmount
  useEffect(() => clearTimers, [clearTimers]);

  // Placed before it paints, and again when its content loads and it grows.
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const card = cardRef.current;
    if (!isVisible || !trigger || !card) return;
    const { width, height } = card.getBoundingClientRect();
    setPlace(placeHoverCard(trigger.getBoundingClientRect(), { width, height }, pageArea(trigger)));
  }, [isVisible, isLoading, data]);

  if (disabled) return <>{children}</>;

  const statusInfo = data ? getStatusInfo(kind, data) : null;
  const summaryLines = data ? getKindSummary(kind, data) : [];
  const labelCount = data?.metadata?.labels ? Object.keys(data.metadata.labels).length : 0;
  const path = buildResourcePath(kind, namespace, name);

  return (
    <span
      ref={triggerRef}
      className={cn("relative inline-flex", className)}
      onMouseEnter={showCard}
      onMouseLeave={hideCard}
      onFocus={showCard}
      onBlur={hideCard}
    >
      {children}

      {isVisible && createPortal(
        <div
          ref={cardRef}
          onMouseEnter={keepCard}
          onMouseLeave={hideCard}
          role="tooltip"
          data-side={place.below ? "bottom" : "top"}
          style={{ top: place.top, left: place.left }}
          className={cn(
            "fixed z-[60]",
            "w-72 rounded-xl border border-border/60",
            "bg-surface-elevated/95 backdrop-blur-xl",
            "shadow-[0_8px_32px_rgba(0,0,0,0.12),0_0_0_1px_rgba(0,0,0,0.04)]",
            "dark:shadow-[0_8px_32px_rgba(0,0,0,0.4),var(--glow-brand-sm)]",
            "animate-fade-in",
            "pointer-events-auto",
          )}
        >
          {/* Arrow, toward the link */}
          <div
            className={cn(
              "absolute w-3 h-3 rotate-45 bg-surface-elevated/95 border-border/60",
              place.below ? "-top-1.5 border-l border-t" : "-bottom-1.5 border-r border-b",
            )}
            style={{ left: place.arrow }}
          />

          {isLoading ? (
            <div className="flex items-center justify-center py-6 gap-2 text-content-tertiary text-xs">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              {t("common.loading")}
            </div>
          ) : data ? (
            <div className="p-3.5 space-y-3">
              {/* Header: kind badge + status + name */}
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-content-tertiary px-1.5 py-0.5 rounded bg-surface-inset border border-border">
                    {kind}
                  </span>
                  {statusInfo && (
                    <span className={cn("inline-flex items-center gap-1 text-xs font-medium rounded-full px-2 py-0.5", statusInfo.style.color, statusInfo.style.bgColor)}>
                      <span className={cn("w-1.5 h-1.5 rounded-full", statusInfo.style.bgColor.replace("/15", ""))} />
                      {statusInfo.label}
                    </span>
                  )}
                </div>
                <p className="text-sm font-semibold text-content font-mono truncate">{name}</p>
              </div>

              {/* Meta row */}
              <div className="flex items-center gap-3 text-xs text-content-tertiary">
                {data.metadata?.creationTimestamp && (
                  <span className="flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    {formatAge(data.metadata.creationTimestamp)}
                  </span>
                )}
                {labelCount > 0 && (
                  <span className="flex items-center gap-1">
                    <Tag className="w-3 h-3" />
                    {t("resourceHoverCard.n.label", { count: labelCount })}
                  </span>
                )}
                {data.metadata?.namespace && data.metadata.namespace !== "_" && (
                  <span className="flex items-center gap-1">
                    <Box className="w-3 h-3" />
                    {data.metadata.namespace}
                  </span>
                )}
              </div>

              {/* Kind-specific summary */}
              {summaryLines.length > 0 && (
                <div className="space-y-1 text-xs text-content-secondary bg-surface-inset/60 rounded-lg px-3 py-2">
                  {summaryLines.map((line, i) => (
                    <div key={i} className="flex items-center gap-1.5 font-mono">
                      <span className="w-1 h-1 rounded-full bg-content-tertiary/40 shrink-0" />
                      {line}
                    </div>
                  ))}
                </div>
              )}

              {/* Actions */}
              <div className="flex items-center gap-1.5 pt-0.5">
                <Link
                  to={scoped(path)}
                  onClick={(e) => e.stopPropagation()}
                  className="flex-1 flex items-center justify-center gap-1.5 text-xs font-medium text-accent bg-accent-muted hover:bg-accent/15 rounded-lg px-2.5 py-1.5 transition-colors"
                >
                  <ArrowRight className="w-3 h-3" />
                  {t("hoverCard.viewDetails")}
                </Link>
                <Link
                  to={scoped(`${path}?tab=yaml`)}
                  onClick={(e) => e.stopPropagation()}
                  className="flex items-center justify-center gap-1 text-xs text-content-tertiary hover:text-content bg-surface-inset hover:bg-surface-inset/80 rounded-lg px-2.5 py-1.5 transition-colors"
                  title={t("hoverCard.viewYaml")}
                  aria-label={t("hoverCard.viewYaml")}
                >
                  <FileCode className="w-3 h-3" />
                </Link>
                <Link
                  to={scoped(`${path}?tab=events`)}
                  onClick={(e) => e.stopPropagation()}
                  className="flex items-center justify-center gap-1 text-xs text-content-tertiary hover:text-content bg-surface-inset hover:bg-surface-inset/80 rounded-lg px-2.5 py-1.5 transition-colors"
                  title={t("hoverCard.viewEvents")}
                  aria-label={t("hoverCard.viewEvents")}
                >
                  <Activity className="w-3 h-3" />
                </Link>
              </div>
            </div>
          ) : null}
        </div>,
        document.body,
      )}
    </span>
  );
});
