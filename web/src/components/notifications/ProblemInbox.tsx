// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The bell's panel: what needs attention in the current cluster, as the
 * Overview counts it (problems and firing alerts that name no object), what
 * started since you last looked first, then the other clusters that have
 * problems. It says when it couldn't check, or not everything, and that
 * nothing needs attention only for a complete answer. Closing it marks what
 * it showed as seen. Kubernetes events are on the Timeline and each
 * object's Events tab.
 */
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Bell, CheckCircle2, Settings, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";

import { ALERTS_HREF } from "@/components/problems/ProblemEvidence";
import { problemTitle, useAlikeHref, useProblemHref } from "@/components/problems/ProblemItem";
import { QueryError } from "@/components/shared/QueryError";
import { alertInboxKey, inboxKey, useProblemInbox } from "@/hooks/cluster/useProblemInbox";
import { type AttentionRow, useClustersProblems, withAlerts } from "@/hooks/cluster/useProblems";
import { useScopedHref } from "@/hooks/ui/useScopedHref";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { t } from "@/i18n";
import { problemLabel, TONE_DOT, TONE_TEXT } from "@/kinds/status";
import { switchContext } from "@/lib/context";
import { HOLDS_NO_CHANGE } from "@/lib/key-scope";
import { joinWords, kindsText } from "@/lib/kinds-text";
import { cn, formatAge } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

const keyOf = (r: AttentionRow) => (r.problem ? inboxKey(r.problem) : alertInboxKey(r.alert));

/** How long the panel takes to slide out (its duration-200), showing its list until it is gone. */
const SLIDE_OUT_MS = 200;
const NO_ROWS: AttentionRow[] = [];

export function ProblemInbox() {
  const isOpen = useAppStore((s) => s.notificationsPanelOpen);
  const setOpen = useAppStore((s) => s.setNotificationsPanelOpen);
  const { cluster, rows, alerts, unseen, markSeen, isLoading, error, refetch, answered, unavailable, unanswered, notChecked, notCheckedRateLimited } = useProblemInbox();
  const { data: clusters } = useClustersProblems(isOpen);
  const href = useProblemHref();
  const alikeHref = useAlikeHref();
  const scoped = useScopedHref();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const trapRef = useFocusTrap<HTMLDivElement>(isOpen);

  // Closed, the panel holds only its frame: its list renders when it opens
  // and stays while it slides out. Every page has the panel, and a cluster
  // with hundreds of problems made thousands of hidden elements.
  const [lastOpen, setLastOpen] = useState(isOpen);
  const [slidingOut, setSlidingOut] = useState(false);
  if (lastOpen !== isOpen) {
    setLastOpen(isOpen);
    setSlidingOut(!isOpen);
  }
  useEffect(() => {
    if (!slidingOut) return;
    const timer = setTimeout(() => setSlidingOut(false), SLIDE_OUT_MS);
    return () => clearTimeout(timer);
  }, [slidingOut]);
  const showList = isOpen || slidingOut;

  // New ones first, then as the Overview orders them (errors first, then the newest).
  const ordered = useMemo(() => (showList ? withAlerts(rows, alerts).sort((a, b) => Number(unseen.has(keyOf(b))) - Number(unseen.has(keyOf(a)))) : NO_ROWS), [showList, rows, alerts, unseen]);
  const others = useMemo(() => (clusters ?? []).filter((c) => c.context !== cluster && c.reachable && c.counts.error + c.counts.warn > 0), [clusters, cluster]);
  // What the answer left out, in the words of the Overview's headline.
  const missing = unavailable.length > 0
    ? t("overview.cantCheckHeadline", { kinds: kindsText(unavailable) })
    : unanswered.length > 0
      ? t("overview.unansweredHeadline", { kinds: kindsText(unanswered) })
      : notChecked.length > 0 ? t(notCheckedRateLimited ? "overview.namespacesRateLimited" : "overview.namespacesNotChecked", { namespaces: joinWords(notChecked) }) : undefined;

  // What the panel showed counts as seen once it closes, so "New" stays while you read.
  const shown = useRef({ rows, alerts });
  useEffect(() => { if (isOpen) shown.current = { rows, alerts }; }, [isOpen, rows, alerts]);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !isOpen) markSeen(shown.current.rows, shown.current.alerts);
    wasOpen.current = isOpen;
  }, [isOpen, markSeen]);

  useEffect(() => {
    if (!isOpen) return;
    // Not one the toasts took.
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) setOpen(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isOpen, setOpen]);

  const go = (to: string) => { setOpen(false); void navigate(to); };

  return (
    <>
      <div
        className={cn("fixed inset-0 z-40 bg-black/30 transition-opacity duration-200", isOpen ? "opacity-100" : "pointer-events-none opacity-0")}
        onClick={() => setOpen(false)}
        aria-hidden="true"
      />
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="inbox-title"
        {...{ [HOLDS_NO_CHANGE]: "" }}
        // Closed, it stays mounted to slide in; keep it out of reach until then.
        inert={!isOpen}
        aria-hidden={!isOpen || undefined}
        className={cn(
          "fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l border-border bg-surface transition-[translate,box-shadow] duration-200 ease-out sm:w-[26rem]",
          // Closed, it sits past the right edge, where a shadow would still fall on the page.
          isOpen ? "translate-x-0 shadow-2xl" : "translate-x-full shadow-none",
        )}
      >
        <header className="flex items-center gap-2 border-b border-border px-4 py-3">
          <Bell className="size-4 text-content-secondary" aria-hidden />
          <h2 id="inbox-title" className="text-sm font-semibold text-content">{t("inbox.title")}</h2>
          {unseen.size > 0 && <span className="kg-badge bg-status-error-muted text-status-error">{t("inbox.newCount", { count: unseen.size })}</span>}
          <button type="button" onClick={() => setOpen(false)} className="kg-btn-ghost ml-auto rounded-md p-1.5" aria-label={t("inbox.close")}>
            <X className="size-4" aria-hidden />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {showList && (
            <>
              <p className="px-4 pb-1 pt-3 text-xs font-medium text-content-tertiary">{cluster}</p>
              {isLoading && ordered.length === 0 ? (
                <p className="px-4 py-6 text-sm text-content-tertiary">{t("inbox.loading")}</p>
              ) : error && !answered ? (
                <QueryError error={error} onRetry={() => void refetch()} headings={{ failed: t("overview.couldNotCheck") }} compact className="py-6" />
              ) : (
                <>
                  {missing && (
                    <p className="flex items-start gap-2 px-4 py-3 text-sm text-content-secondary">
                      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-warning" aria-hidden />
                      {missing}
                    </p>
                  )}
                  {ordered.length > 0 ? (
                    <ul aria-label={t("inbox.listLabel", { cluster })}>
                      {ordered.map((r) => {
                        const isNew = unseen.has(keyOf(r));
                        const tone = r.problem ? r.problem.summary.tone : r.alert.tone;
                        // A row for several alike objects says how many and what they share, and opens their list.
                        const alike = !!r.problem?.alike;
                        const name = r.problem ? problemTitle(r.problem) : r.alert.name;
                        const since = r.problem ? r.problem.summary.since : r.alert.since;
                        const what = alike ? undefined : r.problem ? problemLabel(r.problem.summary) || r.problem.summary.state : t("overview.alertFiring");
                        const to = r.problem ? scoped(alike ? alikeHref(r.problem) : href(r.problem)) : ALERTS_HREF;
                        const meta = r.problem ? [r.problem.kind, r.problem.namespace] : [r.alert.severity, r.alert.namespace];
                        return (
                          <li key={keyOf(r)}>
                            <Link to={to} onClick={() => setOpen(false)} className="flex gap-3 px-4 py-2.5 hover:bg-surface-hover">
                              <span className={cn("mt-1.5 size-2 shrink-0 rounded-full", TONE_DOT[tone])} aria-hidden />
                              <span className="min-w-0 flex-1">
                                <span className="flex items-baseline gap-2">
                                  <span className={cn("truncate text-[0.8125rem] text-content", r.problem && !alike && "font-mono")}>{name}</span>
                                  {isNew && <span className="kg-badge shrink-0 bg-accent-muted text-accent">{t("inbox.new")}</span>}
                                </span>
                                {what && <span className={cn("block text-xs", TONE_TEXT[tone])}>{what}</span>}
                                <span className="block text-xs text-content-tertiary">
                                  {[...meta, since ? t("overview.forDuration", { duration: formatAge(since) }) : ""].filter(Boolean).join(" · ")}
                                </span>
                              </span>
                            </Link>
                          </li>
                        );
                      })}
                    </ul>
                  ) : !missing && (
                    <div className="flex items-center gap-2 px-4 py-6 text-sm text-content-secondary">
                      <CheckCircle2 className="size-4 text-status-success" aria-hidden />
                      {t("inbox.allGood")}
                    </div>
                  )}
                </>
              )}

              {others.length > 0 && (
                <section className="mt-2 border-t border-border pt-2" aria-labelledby="inbox-others">
                  <h3 id="inbox-others" className="px-4 pb-1 pt-2 text-xs font-medium text-content-tertiary">{t("inbox.otherClusters")}</h3>
                  <ul>
                    {others.map((c) => (
                      <li key={c.context} className="flex items-center gap-3 px-4 py-2">
                        <span className={cn("size-2 shrink-0 rounded-full", c.counts.error > 0 ? TONE_DOT.error : TONE_DOT.warn)} aria-hidden />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[0.8125rem] text-content">{c.context}</span>
                          <span className="block text-xs text-content-tertiary">
                            {[c.counts.error > 0 && t("fleet.errors", { count: c.counts.error }), c.counts.warn > 0 && t("fleet.warnings", { count: c.counts.warn })].filter(Boolean).join(", ")}
                          </span>
                        </span>
                        <button
                          type="button"
                          className="kg-btn px-2 py-1 text-xs"
                          onClick={() => { setOpen(false); void switchContext(c.context, queryClient).then((ok) => { if (ok) void navigate("/"); }); }}
                        >
                          {t("inbox.switch")}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </div>

        <footer className="flex items-center gap-3 border-t border-border px-4 py-2.5 text-xs">
          <button type="button" className="text-content-link hover:underline" onClick={() => go("/")}>{t("inbox.openOverview")}</button>
          <button type="button" className="text-content-link hover:underline" onClick={() => go("/timeline?show=warnings")}>{t("inbox.events")}</button>
          <button type="button" className="ml-auto inline-flex items-center gap-1 text-content-secondary hover:text-content" onClick={() => go("/settings?tab=notifications")}>
            <Settings className="size-3.5" aria-hidden />
            {t("inbox.settings")}
          </button>
        </footer>
      </div>
    </>
  );
}
