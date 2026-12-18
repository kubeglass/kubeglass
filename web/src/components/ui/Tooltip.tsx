// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tooltip - a short description of its trigger, shown while the pointer is
 * on the trigger or the bubble, and while the trigger has keyboard focus.
 *
 * A tap doesn't open it, and neither does the focus a click or a tap leaves
 * on a button: only keyboard focus (:focus-visible) does, as it does for the
 * focus ring. A trigger a tap does nothing else on, such as a control the
 * user may not use, can ask for a tap to open it too (tap), since a finger
 * has no hover. Escape hides it without moving the pointer or the focus, and
 * the pointer can move onto the bubble without it closing (WCAG 1.4.13).
 *
 * The bubble is as wide as its text, up to maxWidth. It is drawn in the
 * body, over everything, so a list cell or a scrolling box that cuts off
 * its overflow doesn't cut it off. As it opens it goes to the other side of
 * the trigger if it doesn't fit on the one asked for, and moves along its
 * edge to stay in the window (tooltipPlace.ts); it follows the trigger
 * while the page scrolls.
 */
import {
  cloneElement,
  type FocusEvent,
  type HTMLAttributes,
  isValidElement,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { cn } from "@/lib/utils";

import { type Placement, placeTooltip, type TooltipPlace, type TooltipSide } from "./tooltipPlace";

interface TooltipProps extends Omit<HTMLAttributes<HTMLDivElement>, "content"> {
  /** Content shown inside the tooltip bubble */
  content: ReactNode;
  /** Where to place the tooltip relative to the trigger */
  placement?: Placement;
  /** Tooltip content max-width in pixels */
  maxWidth?: number;
  /** Accessible label (defaults to stringified content) */
  "aria-label"?: string;
  /** Use monospace font for content (e.g. code snippets) */
  mono?: boolean;
  /** Shows nothing for now but keeps the trigger as it is, so it keeps its focus. */
  disabled?: boolean;
  /**
   * False when the bubble only repeats the trigger's own name, such as text
   * cut short, so a screen reader doesn't read it twice.
   */
  describes?: boolean;
  /**
   * A tap on the trigger (a finger or a pen, not a mouse) opens it too, and
   * it stays open until a tap elsewhere, another tap on the trigger, or
   * Escape. For a trigger a tap does nothing else on, such as a disabled
   * control: an enabled one keeps its tap for itself.
   */
  tap?: boolean;
  children: ReactNode;
}

// The space between the trigger and the bubble is padding (TOOLTIP_GAP),
// not margin, so the pointer stays on the tooltip on its way from one to
// the other.
const sideClasses: Record<TooltipSide, string> = {
  top: "pb-1.5",
  "top-end": "pb-1.5",
  bottom: "pt-1.5",
  /** Below, its right edge on the trigger's: for triggers near the right of the window. */
  "bottom-end": "pt-1.5",
  left: "pr-1.5",
  right: "pl-1.5",
};

export function Tooltip({
  content,
  placement = "top",
  maxWidth = 360,
  mono = false,
  disabled = false,
  describes = true,
  tap = false,
  children,
  className,
  onPointerEnter,
  onPointerLeave,
  onPointerUp,
  onFocus,
  onBlur,
  ...rest
}: TooltipProps) {
  const tooltipId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  // Where the bubble goes; until it first opens, nowhere in particular (it can't be seen).
  const [place, setPlace] = useState<TooltipPlace | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  // Opened by a tap (tap), until the next tap.
  const [tapped, setTapped] = useState(false);
  // Escape hides it until the pointer or the focus comes to it again.
  const [dismissed, setDismissed] = useState(false);
  const open = (hovered || focused || tapped) && !dismissed && !disabled;

  // Where the bubble fits, worked out as it opens. The bubble is always
  // laid out (only see-through when closed), so its size is there to read.
  const measure = useCallback(() => {
    const wrapper = wrapperRef.current;
    const box = bubbleRef.current?.firstElementChild;
    if (!wrapper || !(box instanceof HTMLElement) || !box.offsetWidth) return;
    const root = document.documentElement;
    const area = { top: 0, left: 0, right: root.clientWidth || window.innerWidth, bottom: root.clientHeight || window.innerHeight };
    setPlace(placeTooltip(wrapper.getBoundingClientRect(), { width: box.offsetWidth, height: box.offsetHeight }, area, placement));
  }, [placement]);

  // Open, it follows the trigger as the page scrolls or the window changes
  // size, and its own size as its text changes ("Copy" to "Copied").
  useEffect(() => {
    if (!open) return;
    let frame = 0;
    const follow = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const resized = new ResizeObserver(follow);
    if (bubbleRef.current?.firstElementChild) resized.observe(bubbleRef.current.firstElementChild);
    window.addEventListener("scroll", follow, { capture: true, passive: true });
    window.addEventListener("resize", follow);
    return () => {
      cancelAnimationFrame(frame);
      resized.disconnect();
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
    };
  }, [open, measure]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setDismissed(true);
      setTapped(false);
      // Shown for keyboard focus, the key is for the tooltip only, as for
      // the other popups on a page: the page's keys skip it, so the page
      // stays. Shown for the pointer, it still does what it does where the
      // focus is.
      if (focused) e.preventDefault();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, focused]);

  // Opened by a tap, a tap anywhere but the trigger and the bubble closes it.
  useEffect(() => {
    if (!tapped) return;
    const onDown = (e: globalThis.PointerEvent) => {
      const at = e.target instanceof Node ? e.target : null;
      if (wrapperRef.current?.contains(at) || bubbleRef.current?.contains(at)) return;
      setTapped(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [tapped]);

  if (!content) return <>{children}</>;

  const enter = (e: PointerEvent<HTMLDivElement>) => {
    onPointerEnter?.(e);
    // A finger has no hover: touching the trigger is a tap on it.
    if (e.pointerType === "touch") return;
    measure();
    setDismissed(false);
    setHovered(true);
  };
  const leave = (e: PointerEvent<HTMLDivElement>) => {
    onPointerLeave?.(e);
    setHovered(false);
  };
  // The end of a tap: a finger or a pen lifted from the trigger. A finger
  // that scrolls the page instead is canceled, and lifts nowhere.
  const lift = (e: PointerEvent<HTMLDivElement>) => {
    onPointerUp?.(e);
    // Not a mouse, which hovering has answered, nor the bubble, whose
    // events come here through the portal.
    if (!tap || e.pointerType === "mouse" || bubbleRef.current?.contains(e.target as Node)) return;
    const shown = tapped && !dismissed;
    if (!shown) measure();
    setDismissed(false);
    setTapped(!shown);
  };
  const focus = (e: FocusEvent<HTMLDivElement>) => {
    onFocus?.(e);
    setDismissed(false);
    const keyboard = e.target.matches(":focus-visible");
    if (keyboard) measure();
    setFocused(keyboard);
  };
  const blur = (e: FocusEvent<HTMLDivElement>) => {
    onBlur?.(e);
    if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
  };

  // The trigger itself carries the description, so it is read when the
  // trigger has focus. The bubble stays out of the accessibility tree, which
  // also keeps it out of lists and tablists that may only contain their items.
  const describedBy = describes && !disabled ? tooltipId : undefined;
  const trigger = isValidElement(children)
    ? cloneElement(children as ReactElement<{ "aria-describedby"?: string }>, { "aria-describedby": describedBy })
    : <span aria-describedby={describedBy}>{children}</span>;

  return (
    <div
      ref={wrapperRef}
      className={cn("relative inline-flex", className)}
      {...rest}
      onPointerEnter={enter}
      onPointerLeave={leave}
      onPointerUp={lift}
      onFocus={focus}
      onBlur={blur}
    >
      {trigger}
      {!disabled && createPortal(<div
        ref={bubbleRef}
        id={tooltipId}
        role="tooltip"
        aria-hidden="true"
        data-state={open ? "open" : "closed"}
        data-side={place?.side ?? placement}
        className={cn(
          // As wide as its text, up to maxWidth, where long text wraps;
          // over dialogs (z-50), the dock and the hover card (z-60), under toasts.
          "fixed z-[70] w-max",
          // Closed, the pointer goes through it to what is under it.
          "pointer-events-none opacity-0 scale-95 motion-reduce:scale-100",
          "data-[state=open]:pointer-events-auto data-[state=open]:opacity-100 data-[state=open]:scale-100",
          "transition-[opacity,scale] duration-150 ease-out",
          // It shows a moment after it opens and fades a while after it
          // closes, so sweeping the pointer across a toolbar doesn't flash
          // every tooltip on the way.
          "delay-300 data-[state=open]:delay-100",
          sideClasses[place?.side ?? placement],
        )}
        style={{ maxWidth, top: place?.top ?? 0, left: place?.left ?? 0 }}
      >
        <div
          className={cn(
            "px-2.5 py-1.5 text-xs leading-relaxed rounded-lg",
            "bg-surface-elevated text-content",
            "border border-border shadow-dropdown",
            "whitespace-pre-wrap break-words",
            mono ? "font-mono" : "font-sans",
          )}
        >
          {content}
        </div>
      </div>, document.body)}
    </div>
  );
}
