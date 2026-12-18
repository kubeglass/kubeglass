// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The list of keyboard shortcuts, toggled with "?": KubeGlass's keys from
 * BUILTIN_KEYS (lib/extension-keys) as this platform writes them, with ⌘
 * only on a Mac and none of the keys the browser keeps there; the filter
 * syntax; and where k9s's keys moved.
 *
 * It starts with the keys of the views on screen ("On this page": a list,
 * an object's page, the logs, the map, the dock; the one the focus was in
 * first), then the keys that work everywhere. The other pages' keys, the
 * filter syntax and the k9s notes are folded under them.
 */
import { ChevronRight, Keyboard, X } from "lucide-react";
import { type ElementType, Fragment, useEffect, useState } from "react";

import { Kbd } from "@/components/ui";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { t, Trans } from "@/i18n";
import { browserKeeps, keyEnv, keyLabel, type KeySection, shortcutRows } from "@/lib/extension-keys";
import { HOLDS_NO_CHANGE } from "@/lib/key-scope";
import { useKeyViews, VIEW_SECTIONS, viewAtFocus } from "@/lib/key-views";
import { useAppStore } from "@/stores/appStore";

interface Row {
  label: string;
  icon?: ElementType;
  /** Each a key or a chord; the others do the same. */
  keys: string[];
  /** k9s's key for the same, when it differs: shown as "k9s key → this key". */
  k9s?: string;
}

interface Section {
  title: string;
  /** A line under the title. */
  note?: string;
  /** keys are what to type (filter syntax), not keys to press. */
  code?: boolean;
  rows: Row[];
}

type ViewSection = (typeof VIEW_SECTIONS)[number];

/** A section of BUILTIN_KEYS, titled. */
function keySection(section: KeySection): Section {
  const env = keyEnv();
  const titles: Record<KeySection, string> = {
    general: t("shortcuts.everywhere"),
    lists: t("shortcuts.lists"),
    pages: t("shortcuts.detailPages"),
    logs: t("shortcuts.logs.title"),
    map: t("shortcuts.map.title"),
    clusters: t("shortcuts.clusters"),
    terminal: t("shortcuts.terminal"),
  };
  const note = section === "terminal" ? (env.mac ? t("shortcuts.terminalNoteMac") : t("shortcuts.terminalNoteOther")) : undefined;
  return { title: titles[section], note, rows: shortcutRows(section, env) };
}

function filterSyntax(): Section {
  return {
    title: t("shortcuts.filterSyntax"),
    note: t("shortcuts.filterSyntaxNote"),
    code: true,
    rows: [
      { keys: ["web"], label: t("shortcuts.filter.text") },
      { keys: ["!Running"], label: t("shortcuts.filter.not") },
      { keys: ["/^api-\\d+$/"], label: t("shortcuts.filter.regex") },
      { keys: ["app=web"], label: t("shortcuts.filter.labels") },
      { keys: ["-l env in (a,b)"], label: t("shortcuts.filter.selector") },
      { keys: ["-f agw"], label: t("shortcuts.filter.fuzzy") },
    ],
  };
}

function fromK9s(): Section {
  const env = keyEnv();
  const key = (k: string) => keyLabel(k, env.mac);
  return {
    title: t("shortcuts.fromK9s"),
    note: t("shortcuts.fromK9sNote"),
    rows: [
      { keys: [":"], k9s: ":pod", label: t("shortcuts.k9s.jump") },
      { keys: [key("Mod-Shift-K")], k9s: ":ctx", label: t("shortcuts.k9s.context") },
      // Off a Mac Ctrl+K is the palette here. On a Mac that is ⌘K, so the row says which Control key k9s means.
      { keys: [key("Shift-K")], k9s: "Ctrl-K", label: env.mac ? t("shortcuts.k9s.killMac", { k9s: key("Ctrl-K"), key: key("Shift-K") }) : t("shortcuts.k9s.kill", { key: key("Mod-K") }) },
      // Ctrl+W closes the browser's tab off a Mac; on a Mac it is free, but W is the key here too.
      { keys: [key("W")], k9s: "Ctrl-W", label: browserKeeps("Ctrl-W", env) ? t("shortcuts.k9s.wideTabKey", { key: key("Ctrl-W") }) : t("shortcuts.k9s.wideColumns") },
      { keys: [key("Z")], k9s: "Ctrl-Z", label: t("shortcuts.k9s.faults") },
      { keys: [key("Shift-Space")], k9s: "Ctrl-Space", label: t("shortcuts.k9s.span") },
      { keys: [key("U")], k9s: "u", label: t("shortcuts.k9s.useNamespace") },
      { keys: [key("X")], k9s: "x", label: t("shortcuts.k9s.decode") },
      { keys: [key("Shift-J")], k9s: "Shift-J", label: t("shortcuts.k9s.owner") },
      { keys: ["0", "1-9"], k9s: "0-9", label: t("shortcuts.k9s.favorites") },
      { keys: ["?"], k9s: "?", label: t("shortcuts.k9s.help") },
    ],
  };
}

/** The views on this page, the one the focus was in first. */
export function viewsHere(shown: readonly ViewSection[], focused: ViewSection | undefined): ViewSection[] {
  return focused ? [focused, ...shown.filter((s) => s !== focused)] : [...shown];
}

function Rows({ section, level, titled = true }: { section: Section; level: "h3" | "h4"; titled?: boolean }) {
  const Heading = level;
  return (
    <div>
      {titled && <Heading className="mb-2.5 text-xs font-semibold text-content-tertiary">{section.title}</Heading>}
      {section.note && <p className="-mt-1.5 mb-2 px-2 text-xs text-content-tertiary">{section.note}</p>}
      <div className="space-y-1">
        {section.rows.map((row) => (
          <div
            key={row.label}
            className="flex items-center justify-between gap-3 py-1.5 px-2 rounded-lg hover:bg-surface-inset transition-colors"
          >
            <div className="flex items-center gap-2.5">
              {row.icon && <row.icon className="size-3.5 shrink-0 text-content-tertiary" aria-hidden="true" />}
              <span className="text-sm text-content-secondary">{row.label}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {row.k9s && (
                <span className="flex items-center gap-1 text-xs text-content-tertiary">
                  <span className="sr-only">{t("shortcuts.k9s.inK9s")}</span>
                  <Kbd>{row.k9s}</Kbd>
                  <span aria-hidden>→</span>
                  <span className="sr-only">{t("shortcuts.k9s.here")}</span>
                </span>
              )}
              {section.code ? (
                <code className="rounded-md border border-border bg-surface-inset px-1.5 py-0.5 font-mono text-xs text-content-secondary">{row.keys[0]}</code>
              ) : row.keys.map((k, i) => (
                <Fragment key={k}>
                  {i > 0 && <span className="text-xs text-content-tertiary">/</span>}
                  <Kbd>{k}</Kbd>
                </Fragment>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Sections folded under a summary, opened on request. */
function Folded({ title, sections, open = false }: { title: string; sections: Section[]; open?: boolean }) {
  if (sections.length === 0) return null;
  return (
    <details open={open} className="group rounded-lg border border-border">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-content-secondary hover:bg-surface-inset [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none" aria-hidden />
        {title}
      </summary>
      <div className="space-y-4 px-2 pt-1 pb-3">
        {/* One section under its own name needs no heading of its own. */}
        {sections.map((s) => <Rows key={s.title} section={s} level="h4" titled={!(sections.length === 1 && s.title === title)} />)}
      </div>
    </details>
  );
}

export function KeyboardShortcuts() {
  const open = useAppStore((s) => s.shortcutsModalOpen);
  const setOpen = useAppStore((s) => s.setShortcutsModalOpen);
  const trapRef = useFocusTrap<HTMLDivElement>(open);
  const shown = useKeyViews();
  // The view the focus was in as the list opened, read before the list takes the focus.
  const [focused, setFocused] = useState<ViewSection | undefined>(() => (open ? viewAtFocus(document.activeElement) : undefined));
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setFocused(viewAtFocus(document.activeElement));
  }

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      // Not one the toasts took.
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  if (!open) return null;

  const here = viewsHere(shown, focused);
  const others = VIEW_SECTIONS.filter((s) => !here.includes(s));
  const lists = here.includes("lists");

  return (
    <div ref={trapRef} className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-6">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-sm"
        onClick={() => setOpen(false)}
        aria-hidden="true"
      />

      {/* Modal: the window's height at most, its body scrolling between the title and the footer. */}
      <div role="dialog" aria-modal="true" aria-labelledby="keyboard-shortcuts-title" {...{ [HOLDS_NO_CHANGE]: "" }} className="relative flex max-h-[calc(100dvh-1.5rem)] w-full max-w-lg mx-4 flex-col bg-surface-elevated border border-border rounded-xl shadow-dropdown animate-fade-in overflow-hidden sm:max-h-[calc(100dvh-3rem)]">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between px-5 py-4 border-b border-border">
          <div className="flex items-center gap-2.5">
            <div className="p-1.5 rounded-lg bg-accent/10">
              <Keyboard className="w-4 h-4 text-accent" aria-hidden="true" />
            </div>
            <h2 id="keyboard-shortcuts-title" className="text-base font-semibold text-content">{t("common.keyboardShortcuts")}</h2>
          </div>
          <button
            onClick={() => setOpen(false)}
            aria-label={t("shortcuts.closeKeyboardShortcuts")}
            className="p-1.5 rounded-lg hover:bg-surface-inset text-content-tertiary hover:text-content transition-colors"
            // The list opens on its keys, which the arrows then scroll.
            data-skip-first-focus=""
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll area with no controls takes focus so the keyboard can scroll it (WCAG 2.1.1) */}
        <div tabIndex={0} className="min-h-0 flex-1 px-5 py-4 overflow-y-auto space-y-4 focus-visible:outline-offset-[-2px]">
          {here.length > 0 && (
            <section className="space-y-4" aria-labelledby="keyboard-shortcuts-here">
              <h3 id="keyboard-shortcuts-here" className="text-sm font-semibold text-content">{t("shortcuts.onThisPage")}</h3>
              {here.map((s) => <Rows key={s} section={keySection(s)} level="h4" />)}
            </section>
          )}
          <Rows section={keySection("general")} level="h3" />
          <Folded title={t("shortcuts.otherPages")} sections={others.map(keySection)} />
          {/* The filter's words are a list's: shown open where there is one. */}
          <Folded title={t("shortcuts.filterSyntax")} sections={[filterSyntax()]} open={lists} />
          <Folded title={t("shortcuts.fromK9s")} sections={[fromK9s()]} />
        </div>

        {/* Footer */}
        <div className="shrink-0 px-5 py-3 border-t border-border bg-surface-inset/50">
          <p className="text-xs text-content-tertiary text-center">
            <Trans k="shortcuts.closeHint" values={{ esc: <Kbd>{/* i18n-ignore */}Esc</Kbd>, help: <Kbd>?</Kbd> }} />
          </p>
        </div>
      </div>
    </div>
  );
}
