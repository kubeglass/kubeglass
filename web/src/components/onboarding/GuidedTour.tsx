// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Step-by-step guided tour overlay for first-time users. */
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Command,
  PanelTop,
  Sidebar,
  Table2,
  Terminal,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { t } from "@/i18n";
import { dockKeyHint, keyHere } from "@/lib/extension-keys";
import { modalDialogOpen } from "@/lib/key-scope";
import { prefersReducedMotion } from "@/lib/motion";
import { isTypingTarget } from "@/lib/typing-target";
import { cn } from "@/lib/utils";
import { useFleetStore } from "@/stores/fleetStore";
interface TourStep {
  id: string;
  targetSelector: string;
  title: string;
  description: string;
  icon: React.ElementType;
}

const TOUR_STEPS: TourStep[] = [
  {
    id: "sidebar",
    targetSelector: '[data-tour="sidebar"]',
    get title() { return t("tour.sidebarNavigation"); },
    get description() { return t("tour.sidebarSections"); },
    icon: Sidebar,
  },
  {
    id: "command-palette",
    targetSelector: '[data-tour="command-palette"]',
    get title() { return t("tour.commandPaletteKey", { key: keyHere("Mod-K") }); },
    get description() { return t("tour.pressKeyToJump", { key: keyHere("Mod-K") }); },
    icon: Command,
  },
  {
    id: "resource-table",
    targetSelector: '[data-tour="resource-table"]',
    get title() { return t("tour.resourceTableShortcuts"); },
    get description() { return t("tour.navigateRowsWithJ"); },
    icon: Table2,
  },
  {
    id: "terminal",
    targetSelector: '[data-tour="terminal"]',
    get title() { return t("tour.inBrowserTerminal"); },
    get description() { return t("tour.dockKey", { key: dockKeyHint("togglePanel")?.label ?? "" }); },
    icon: Terminal,
  },
  {
    id: "detail-tabs",
    targetSelector: '[data-tour="detail-tabs"]',
    get title() { return t("tour.detailViewTabs"); },
    get description() { return t("tour.whenViewingAResource"); },
    icon: PanelTop,
  },
];

type Placement = "top" | "bottom" | "left" | "right";

interface TargetRect {
  top: number;
  left: number;
  width: number;
  height: number;
  /** Computed border-radius of the target element, for matching the ring shape. */
  borderRadius: string;
}

interface GuidedTourProps {
  onFinish?: () => void;
}

/**
 * Adaptive padding around the highlight ring. Scales based on the smaller
 * dimension of the target - small buttons/inputs get less padding so the
 * ring hugs them tightly, large panels get more breathing room.
 */
function adaptivePad(el: Element): number {
  const r = el.getBoundingClientRect();
  const minDim = Math.min(r.width, r.height);
  if (minDim < 40) return 4;   // tiny targets (icons, small buttons)
  if (minDim < 80) return 6;   // medium targets (input fields, buttons)
  return 8;                     // large targets (panels, tables)
}

/** Maximum highlight ring height to prevent absurdly tall highlights (e.g. full-height sidebar). */
const MAX_RING_HEIGHT = 360;
const GAP = 12;
const VIEWPORT_MARGIN = 12;
/** Popover width in px - must match the CSS `.tour-popover` `width`. */
const POPOVER_WIDTH = 352; // 22rem

function computePlacement(rect: TargetRect): Placement {
  const spaceTop = rect.top;
  const spaceBottom = window.innerHeight - (rect.top + rect.height);
  const spaceLeft = rect.left;
  const spaceRight = window.innerWidth - (rect.left + rect.width);
  const max = Math.max(spaceTop, spaceBottom, spaceLeft, spaceRight);
  if (max === spaceBottom) return "bottom";
  if (max === spaceTop) return "top";
  if (max === spaceRight) return "right";
  return "left";
}

/**
 * Compute popover position as absolute pixel values, then clamp to viewport.
 * Uses a two-pass approach: first compute the ideal position relative to the
 * target, then clamp so the popover stays within VIEWPORT_MARGIN of edges.
 */
function computeTooltipStyle(
  rect: TargetRect,
  placement: Placement,
  popoverRef: React.RefObject<HTMLDivElement | null>
): React.CSSProperties {
  const gap = GAP;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  // Measure the actual popover if mounted, otherwise use estimates
  const popoverEl = popoverRef.current;
  const pw = popoverEl ? popoverEl.offsetWidth : POPOVER_WIDTH;
  const ph = popoverEl ? popoverEl.offsetHeight : 180;

  let top: number;
  let left: number;

  switch (placement) {
    case "bottom":
      top = rect.top + rect.height + gap;
      left = rect.left + rect.width / 2 - pw / 2;
      break;
    case "top":
      top = rect.top - gap - ph;
      left = rect.left + rect.width / 2 - pw / 2;
      break;
    case "right":
      top = rect.top + rect.height / 2 - ph / 2;
      left = rect.left + rect.width + gap;
      break;
    case "left":
      top = rect.top + rect.height / 2 - ph / 2;
      left = rect.left - gap - pw;
      break;
  }

  // Clamp to viewport
  left = Math.max(VIEWPORT_MARGIN, Math.min(left, vw - pw - VIEWPORT_MARGIN));
  top = Math.max(VIEWPORT_MARGIN, Math.min(top, vh - ph - VIEWPORT_MARGIN));

  return {
    top: 0,
    left: 0,
    transform: `translate(${Math.round(left)}px, ${Math.round(top)}px)`,
  };
}

/**
 * Compute the caret position so it always points at the center of the target
 * even when the popover has been viewport-clamped off-center.
 */
function computeCaretStyle(
  rect: TargetRect,
  placement: Placement,
  popoverRef: React.RefObject<HTMLDivElement | null>
): React.CSSProperties | undefined {
  const popoverEl = popoverRef.current;
  if (!popoverEl) return undefined;

  const pr = popoverEl.getBoundingClientRect();

  switch (placement) {
    case "bottom":
    case "top": {
      const targetCenterX = rect.left + rect.width / 2;
      const offsetX = targetCenterX - pr.left;
      const clamped = Math.max(12, Math.min(offsetX, pr.width - 12));
      return { left: `${clamped}px` };
    }
    case "left":
    case "right": {
      const targetCenterY = rect.top + rect.height / 2;
      const offsetY = targetCenterY - pr.top;
      const clamped = Math.max(12, Math.min(offsetY, pr.height - 12));
      return { top: `${clamped}px` };
    }
  }
}

/** CSS classes for the caret arrow pointing at the target. */
function caretClasses(p: Placement): string {
  const base =
    "absolute w-2.5 h-2.5 rotate-45 border-border bg-surface-elevated";
  switch (p) {
    case "bottom":
      return cn(base, "-top-[5px] -translate-x-1/2 border-l border-t");
    case "top":
      return cn(base, "-bottom-[5px] -translate-x-1/2 border-r border-b");
    case "left":
      return cn(base, "-right-[5px] -translate-y-1/2 border-r border-t");
    case "right":
      return cn(base, "-left-[5px] -translate-y-1/2 border-l border-b");
  }
}

/**
 * Read the viewport-relative bounding box of an element, expanding by
 * adaptive padding. Reads the element's computed border-radius so the
 * ring can match the target's shape, and clamps very tall targets.
 */
function readRect(el: Element): TargetRect {
  const r = el.getBoundingClientRect();
  const pad = adaptivePad(el);

  // Read the target's border-radius so the ring matches its shape.
  const computed = getComputedStyle(el);
  const rawRadius = computed.borderRadius || "0px";
  // Expand the radius by the padding amount so the ring's curvature aligns
  // with the target's corners when offset outward.
  const expandedRadius = expandBorderRadius(rawRadius, pad);

  // Clamp height for very tall targets (e.g. full-height sidebar)
  const rawHeight = r.height + pad * 2;
  const clamped = rawHeight > MAX_RING_HEIGHT;
  const height = clamped ? MAX_RING_HEIGHT : rawHeight;
  // When clamped, center the ring vertically on the visible portion of the target
  const top = clamped
    ? r.top + r.height / 2 - MAX_RING_HEIGHT / 2
    : r.top - pad;

  return {
    top,
    left: r.left - pad,
    width: r.width + pad * 2,
    height,
    borderRadius: expandedRadius,
  };
}

/**
 * Expand a CSS border-radius value by `pad` pixels. Handles single-value
 * shorthand ("8px") and multi-value shorthand ("8px 4px 8px 4px").
 */
function expandBorderRadius(raw: string, pad: number): string {
  const parts = raw.split(/\s+/);
  return parts
    .map((v) => {
      const px = parseFloat(v);
      if (Number.isNaN(px)) return v;
      return `${Math.round(px + pad)}px`;
    })
    .join(" ");
}

/**
 * Walk up the DOM to find the nearest scrollable ancestor.
 * Uses `getComputedStyle` so it works with CSS-class-based overflow
 * (e.g. `overflow-y-auto`), not just inline `style` attributes.
 */
function findScrollParent(el: Element): Element | Document {
  let node: Element | null = el.parentElement;
  while (node) {
    const { overflowX, overflowY } = getComputedStyle(node);
    if (
      overflowY === "auto" ||
      overflowY === "scroll" ||
      overflowX === "auto" ||
      overflowX === "scroll"
    ) {
      return node;
    }
    node = node.parentElement;
  }
  return document;
}

/**
 * Non-modal guided tour rendered via a React portal.
 * No overlay, no blur, no dimming. Just a floating popover + subtle highlight ring.
 */
export function GuidedTour({ onFinish }: GuidedTourProps) {
  const isMobile = useIsMobile();
  const tourCompleted = useFleetStore((s) => s.tourCompleted);
  const setTourCompleted = useFleetStore((s) => s.setTourCompleted);

  const [currentIndex, setCurrentIndex] = useState(0);
  const [targetRect, setTargetRect] = useState<TargetRect | null>(null);
  const [placement, setPlacement] = useState<Placement>("bottom");
  // Tour is opt-in only - hidden by default, triggered via
  // "kubeglass:restart-tour" custom event from Help or Settings.
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const handleRestart = () => {
      setTourCompleted(false);
      setCurrentIndex(0);
      setVisible(true);
    };
    window.addEventListener("kubeglass:restart-tour", handleRestart);
    return () => window.removeEventListener("kubeglass:restart-tour", handleRestart);
  }, [setTourCompleted]);

  const liveRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  /** Guards against re-entrancy in scrollIntoView during scroll handlers. */
  const isScrollingRef = useRef(false);
  /** rAF handle for throttled scroll measurement. */
  const rafRef = useRef(0);


  // Whether the tour should be active (not completed, and visible)
  const inactive = tourCompleted || !visible;

  // On mobile, show a curated subset of steps - the most important for
  // touch-based workflows: the sidebar (its menu button while it is
  // closed) and search.
  const MOBILE_STEP_IDS = new Set(["sidebar", "command-palette"]);

  const visibleStepIndices = useMemo(() => {
    if (inactive) return [];
    const indices: number[] = [];
    for (let i = 0; i < TOUR_STEPS.length; i++) {
      const step = TOUR_STEPS[i];
      if (!step) continue;
      // On mobile, only show mobile-friendly steps
      if (isMobile && !MOBILE_STEP_IDS.has(step.id)) continue;
      if (document.querySelector(step.targetSelector)) {
        indices.push(i);
      }
    }
    return indices;
    // Re-evaluate whenever the user navigates to a new step
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentIndex, inactive]);

  // Position within the visible-steps array
  const visiblePos = visibleStepIndices.indexOf(currentIndex);
  const currentStep = TOUR_STEPS[currentIndex];
  const visibleTotal = visibleStepIndices.length;

  // If launched and no steps are visible at all, auto-finish
  useEffect(() => {
    if (inactive) return;
    if (visibleStepIndices.length === 0) {
      setTourCompleted(true);
      setVisible(false);
      onFinish?.();
    } else if (visiblePos === -1) {
      // Current index not visible - jump to first visible step
      setCurrentIndex(visibleStepIndices[0] ?? 0);
    }
  }, [visibleStepIndices, visiblePos, setTourCompleted, onFinish, inactive]);

  const measure = useCallback(() => {
    if (inactive || !currentStep) return;
    const el = document.querySelector(currentStep.targetSelector);
    if (el) {
      const rect = readRect(el);
      setTargetRect(rect);
      setPlacement(computePlacement(rect));
    } else {
      setTargetRect(null);
    }
  }, [currentStep, inactive]);

  // Separated from `measure` to avoid the feedback loop where scroll events
  // re-call scrollIntoView. Uses `scrollend` (Baseline 2024) when available,
  // with a timeout fallback.
  useEffect(() => {
    if (inactive || !currentStep) return;
    const el = document.querySelector(currentStep.targetSelector);
    if (!el) {
      setTargetRect(null);
      return;
    }

    // If the element is already fully in view, just measure immediately.
    const r = el.getBoundingClientRect();
    const inView =
      r.top >= 0 &&
      r.left >= 0 &&
      r.bottom <= window.innerHeight &&
      r.right <= window.innerWidth;

    if (inView) {
      measure();
      return;
    }

    // Scroll, then wait for scroll to actually finish before measuring.
    isScrollingRef.current = true;

    let cleaned = false;
    const onScrollEnd = () => {
      if (cleaned) return;
      cleaned = true;
      isScrollingRef.current = false;
      // Double-rAF to let the browser settle after scroll.
      requestAnimationFrame(() => requestAnimationFrame(measure));
      cleanup();
    };

    // Find the real scrollable ancestor using computed styles.
    const scrollContainer = findScrollParent(el);
    scrollContainer.addEventListener("scrollend", onScrollEnd, { once: true });

    // Fallback: if `scrollend` doesn't fire (e.g. element was already nearly
    // in view and the browser didn't generate a scroll event, or reduced-motion
    // causes an instant scroll), use a timeout.
    // Read as it scrolls: Turn off animations may change during the tour.
    const still = prefersReducedMotion();
    const fallbackTimer = window.setTimeout(onScrollEnd, still ? 50 : 400);

    function cleanup() {
      scrollContainer.removeEventListener("scrollend", onScrollEnd);
      window.clearTimeout(fallbackTimer);
    }

    el.scrollIntoView({
      behavior: still ? "instant" : "smooth",
      block: "nearest",
      inline: "nearest",
    });

    return cleanup;
  }, [currentStep, inactive, measure]);

  useEffect(() => {
    if (inactive) return;

    const throttledMeasure = () => {
      // Skip re-measurement while we're scrolling the target into view -
      // the scrollend handler above will take care of measuring.
      if (isScrollingRef.current) return;
      cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(measure);
    };

    window.addEventListener("resize", throttledMeasure);
    window.addEventListener("scroll", throttledMeasure, true);
    return () => {
      window.removeEventListener("resize", throttledMeasure);
      window.removeEventListener("scroll", throttledMeasure, true);
      cancelAnimationFrame(rafRef.current);
    };
  }, [measure, inactive]);

  useEffect(() => {
    if (inactive || !currentStep) return;
    const el = document.querySelector(currentStep.targetSelector);
    if (!el) return;

    const ro = new ResizeObserver(() => {
      if (!isScrollingRef.current) measure();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [currentStep, inactive, measure]);

  // On first render `popoverRef.current` is null, so `computeTooltipStyle`
  // uses estimated dimensions.  Once the popover is in the DOM its real
  // width/height are available - re-measure to get pixel-perfect placement.
  useEffect(() => {
    if (inactive || !popoverRef.current || !targetRect) return;
    const ro = new ResizeObserver(() => {
      // The popover's own size changed (content reflow, font load, etc.)
      // or it just mounted - recompute the placement with real dimensions.
      if (!isScrollingRef.current) measure();
    });
    ro.observe(popoverRef.current);
    return () => ro.disconnect();
  }, [inactive, targetRect, measure]);

  useEffect(() => {
    if (liveRef.current && currentStep && !inactive) {
      liveRef.current.textContent = t("tour.liveStep", { step: visiblePos + 1, total: visibleTotal, title: currentStep.title });
    }
  }, [currentIndex, currentStep, visiblePos, visibleTotal, inactive]);

  const goNext = useCallback(() => {
    const nextPos = visiblePos + 1;
    if (nextPos < visibleStepIndices.length) {
      setCurrentIndex((c) => visibleStepIndices[nextPos] ?? c);
    } else {
      // No more visible steps - tour done
      setTourCompleted(true);
      setVisible(false);
      onFinish?.();
    }
  }, [visiblePos, visibleStepIndices, setTourCompleted, onFinish]);

  const goBack = useCallback(() => {
    const prevPos = visiblePos - 1;
    if (prevPos >= 0) {
      setCurrentIndex((c) => visibleStepIndices[prevPos] ?? c);
    }
  }, [visiblePos, visibleStepIndices]);

  const skipTour = useCallback(() => {
    setTourCompleted(true);
    setVisible(false);
    onFinish?.();
  }, [setTourCompleted, onFinish]);

  // The tour is non-modal: its keys are only those nothing else has. Not in
  // a field, not Enter on a button or link (its own Skip and Back do what
  // they say), not the arrows of a widget that has its own, and not while
  // a dialog or menu over the page has the keyboard.
  useEffect(() => {
    if (inactive) return;
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || isTypingTarget(e.target)) return;
      if (modalDialogOpen() || document.querySelector("[role=menu]")) return;
      const target = e.target instanceof Element ? e.target : null;
      if (e.key === "Enter" && target?.closest("button, a[href], [role=button], [role=row], [role=option], [role=menuitem], [role=tab]")) return;
      if (e.key.startsWith("Arrow") && target?.closest("[role=listbox], [role=grid], [role=tree], [role=tablist], [role=radiogroup], [role=slider], [role=separator]")) return;
      if (e.key === "ArrowRight" || e.key === "Enter") {
        e.preventDefault();
        goNext();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        goBack();
      } else if (e.key === "Escape") {
        e.preventDefault();
        skipTour();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [goNext, goBack, skipTour, inactive]);

  if (inactive || !visible || !currentStep || visiblePos === -1) return null;

  const reduceMotion = prefersReducedMotion();

  const tooltipStyle = targetRect
    ? computeTooltipStyle(targetRect, placement, popoverRef)
    : { top: 0, left: 0, transform: "translate(calc(50vw - 50%), calc(50vh - 50%))" };

  const caretStyle = targetRect
    ? computeCaretStyle(targetRect, placement, popoverRef)
    : undefined;

  const portalContent = (
    <>
      {/* ARIA live region */}
      <div ref={liveRef} className="sr-only" aria-live="assertive" aria-atomic="true" />

      {/* Subtle highlight ring around the target - no overlay behind it */}
      {targetRect && (
        <div
          className={cn(
            "fixed pointer-events-none z-[9998] tour-highlight-ring",
            !reduceMotion && "transition-[transform,width,height,border-radius] duration-300 ease-out"
          )}
          style={{
            top: 0,
            left: 0,
            width: targetRect.width,
            height: targetRect.height,
            borderRadius: targetRect.borderRadius,
            transform: `translate(${targetRect.left}px, ${targetRect.top}px)`,
          }}
          aria-hidden="true"
        />
      )}

      {/* Floating tooltip */}
      <div
        ref={popoverRef}
        className={cn(
          "tour-popover fixed z-[9999]",
          !reduceMotion && "transition-transform duration-300 ease-out"
        )}
        style={tooltipStyle}
        role="dialog"
        aria-label={t("tour.tour", { title: currentStep.title })}
      >
        {/* Caret arrow pointing at the target */}
        {targetRect && (
          <div
            className={caretClasses(placement)}
            style={caretStyle}
            aria-hidden="true"
          />
        )}

        {/* Step header */}
        <div className="flex items-start gap-3 mb-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-muted ring-1 ring-accent/20">
            <currentStep.icon className="h-[18px] w-[18px] text-accent" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-[0.9375rem] font-semibold tracking-tight text-content leading-snug">
              {currentStep.title}
            </h3>
            <p className="text-[0.8125rem] text-content-secondary mt-1 leading-relaxed">
              {currentStep.description}
            </p>
          </div>
          <button
            type="button"
            onClick={skipTour}
            className="shrink-0 rounded-md p-1 text-content-tertiary hover:text-content hover:bg-surface-inset focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent transition-colors"
            aria-label={t("tour.closeTour")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Step dots - only visible steps */}
        <div className="flex items-center justify-center gap-1 mb-3">
          {visibleStepIndices.map((stepIdx, pos) => (
            <span
              key={stepIdx}
              className={cn(
                "rounded-full transition-all duration-150",
                pos === visiblePos
                  ? "w-5 h-1.5 bg-accent rounded-full"
                  : pos < visiblePos
                    ? "w-1.5 h-1.5 bg-accent/40"
                    : "w-1.5 h-1.5 bg-content-tertiary/20"
              )}
            />
          ))}
        </div>

        {/* Navigation */}
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={skipTour}
            className="text-xs text-content-tertiary hover:text-content-secondary transition-colors rounded px-1 py-0.5"
            aria-label={t("tour.skipTour")}
          >
            {t("tour.skip")}
          </button>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              onClick={goBack}
              disabled={visiblePos <= 0}
              variant="ghost"
              size="xs"
              className={cn(
                "disabled:opacity-30 disabled:cursor-not-allowed",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              )}
              aria-label={t("tour.previousStep")}
            >
              <ArrowLeft className="h-3 w-3" />
              {t("tour.back")}
            </Button>
            <Button
              type="button"
              onClick={goNext}
              variant="primary"
              size="xs"
              className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2"
              aria-label={visiblePos < visibleTotal - 1 ? t("tour.nextStep") : t("tour.finishTour")}
            >
              {visiblePos < visibleTotal - 1 ? (
                <>
                  {t("tour.next")}
                  <ArrowRight className="h-3 w-3" />
                </>
              ) : (
                <>
                  {t("tour.done")}
                  <Check className="h-3 w-3" />
                </>
              )}
            </Button>
          </div>
        </div>
      </div>
    </>
  );

  return createPortal(portalContent, document.body);
}
