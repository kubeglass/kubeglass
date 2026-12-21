// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Troubleshoot panel - automated diagnostics for pods, services, ingresses, and PVCs. */
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Info,
  Loader2,
  RotateCcw,
  ScrollText,
  Stethoscope,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useCopyToClipboard } from "@/hooks/ui/useCopyToClipboard";
import { t } from "@/i18n";
import { eventsUID } from "@/lib/kube-objects";
import { cn } from "@/lib/utils";

import { buildDeploymentSteps, runDeploymentSteps } from "./deployment-steps";
import { buildPodSteps, runPodSteps } from "./pod-steps";
import { buildServiceSteps, runServiceSteps } from "./service-steps";
import type {
  StepStatus,
  TroubleshootPanelProps,
  TroubleshootStep,
} from "./types";
import { eventsUnreadable, fetchResourceEvents } from "./types";
import { KIND_STEPS } from "./workload-steps";
/** Status icon component for each step state. */
function StepIcon({ status }: { status: StepStatus }) {
  switch (status) {
    case "pass":
      return <CheckCircle2 className="w-5 h-5 text-status-success flex-shrink-0" aria-label={t("troubleshootPanel.passed")} />;
    case "fail":
      return <XCircle className="w-5 h-5 text-status-error flex-shrink-0" aria-label={t("common.failed")} />;
    case "warn":
      return <AlertTriangle className="w-5 h-5 text-status-warning flex-shrink-0" aria-label={t("common.warning")} />;
    case "checking":
      return <Loader2 className="w-5 h-5 text-accent animate-spin flex-shrink-0" aria-label={t("troubleshootPanel.checking")} />;
    case "error":
      return <XCircle className="w-5 h-5 text-status-error flex-shrink-0" aria-label={t("common.error")} />;
    default:
      return <div className="w-5 h-5 rounded-full border-2 border-content-tertiary/30 flex-shrink-0" aria-label={t("common.pending")} />;
  }
}

/** Generate a Markdown troubleshooting report from completed steps. */
function generateReport(
  kind: string,
  name: string,
  namespace: string,
  steps: TroubleshootStep[],
): string {
  const statusWord: Record<StepStatus, string> = {
    pass: "Passed",
    fail: "Failed",
    warn: "Warning",
    error: "Error",
    checking: "Checking",
    pending: "Not run",
  };
  const lines: string[] = [
    `# Troubleshoot Report: ${kind}/${name}`,
    `**Namespace:** ${namespace}`,
    `**Generated:** ${new Date().toISOString()}`,
    "",
    "## Diagnostic Steps",
    "",
  ];
  for (const step of steps) {
    lines.push(`### ${step.title} (${statusWord[step.status]})`);
    lines.push(`> ${step.description}`);
    lines.push("");
    if (step.detail) {
      lines.push(step.detail);
      lines.push("");
    }
  }
  const passed = steps.filter((s) => s.status === "pass").length;
  const failed = steps.filter((s) => s.status === "fail").length;
  const warned = steps.filter((s) => s.status === "warn").length;
  lines.push("---");
  lines.push(`**Summary:** ${passed} passed, ${failed} failed, ${warned} warnings out of ${steps.length} checks.`);
  return lines.join("\n");
}

/**
 * The Checks card on a detail page: runs the diagnostic steps for the
 * object's kind in order. Failed steps open with their detail, passed
 * ones fold away, and the results copy out as a Markdown report.
 */
export function TroubleshootPanel({
  resourceKind,
  resourceName,
  namespace,
  resource,
  readPods,
}: TroubleshootPanelProps) {
  const initialSteps = useMemo((): TroubleshootStep[] => {
    const kind = resourceKind.toLowerCase();
    if (kind === "pod") return buildPodSteps(resource, namespace, resourceName);
    if (kind === "deployment") return buildDeploymentSteps(resource, namespace, resourceName);
    if (kind === "service") return buildServiceSteps(resource, namespace, resourceName);
    // Fallback: generic checks, after a Job's, StatefulSet's or DaemonSet's own
    return [
      ...(KIND_STEPS[kind]?.build() ?? []),
      {
        id: "generic-events",
        title: t("troubleshootPanel.resourceEvents"),
        description: t("troubleshootPanel.checkForWarningEvents"),
        status: "pending",
        detail: "",
        expanded: false,
      },
    ];
  }, [resourceKind, resourceName, namespace, resource]);

  const [steps, setSteps] = useState<TroubleshootStep[]>(initialSteps);
  // Checks start automatically on mount, so the panel starts in the running state.
  const [isRunning, setIsRunning] = useState(true);
  const abortRef = useRef<AbortController | null>(null);
  const { copied, copy } = useCopyToClipboard();

  const [showPassed, setShowPassed] = useState(false);

  /** Update a single step by ID, merging partial changes. A failure opens its detail. */
  const updateStep = useCallback((id: string, patch: Partial<TroubleshootStep>) => {
    const open = patch.status === "fail" ? { expanded: true } : {};
    setSteps((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch, ...open } : s)));
  }, []);

  /** Toggle the expanded state of a step. */
  const toggleExpand = useCallback((id: string) => {
    setSteps((prev) => prev.map((s) => (s.id === id ? { ...s, expanded: !s.expanded } : s)));
  }, []);

  /** Runs every diagnostic step in order. Callers reset state first. */
  const executeChecks = useCallback(async () => {
    const controller = new AbortController();
    abortRef.current = controller;

    const kind = resourceKind.toLowerCase();

    // Once the panel is gone (the run is aborted on unmount), a check that
    // still answers changes nothing.
    const stepUpdater = (id: string, patch: Partial<TroubleshootStep>) => {
      if (!controller.signal.aborted) updateStep(id, patch);
    };

    try {
      if (kind === "pod") {
        await runPodSteps(resource, namespace, resourceName, stepUpdater, controller.signal);
      } else if (kind === "deployment") {
        await runDeploymentSteps(resource, namespace, resourceName, stepUpdater, controller.signal);
      } else if (kind === "service") {
        await runServiceSteps(resource, namespace, resourceName, stepUpdater, controller.signal);
      } else {
        await KIND_STEPS[kind]?.run(resource, namespace, resourceName, stepUpdater, controller.signal, readPods);
        if (controller.signal.aborted) return;
        // Generic: just fetch events
        stepUpdater("generic-events", { status: "checking" });
        const events = await fetchResourceEvents(namespace, resourceKind, resourceName, controller.signal, eventsUID(resource)).catch((e: unknown) => {
          if (!controller.signal.aborted) stepUpdater("generic-events", { status: "error", detail: eventsUnreadable(e) });
          return undefined;
        });
        if (events) {
          const warnings = events.filter((e) => e.type === "Warning");
          stepUpdater("generic-events", {
            status: warnings.length > 0 ? "warn" : "pass",
            detail: warnings.length > 0
              ? t("troubleshootPanel.warnings", { count: warnings.length, messages: warnings.slice(0, 5).map((e) => e.message).join("; ") })
              : t("troubleshootPanel.noWarnings", { count: events.length }),
          });
        }
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        // Unexpected error - don't crash the UI.
        if (import.meta.env.DEV) console.error("[TroubleshootPanel] Unexpected error:", err);
      }
    } finally {
      if (!controller.signal.aborted) setIsRunning(false);
    }
  }, [resource, resourceKind, resourceName, namespace, updateStep, readPods]);

  /** Re-runs every check from a clean slate. */
  const runChecks = useCallback(() => {
    setSteps(initialSteps.map((s) => ({ ...s, status: "pending", detail: "", expanded: false })));
    setIsRunning(true);
    void executeChecks();
  }, [initialSteps, executeChecks]);

  const finishedSteps = steps.filter((s) => s.status !== "pending" && s.status !== "checking").length;
  const progress = isRunning ? Math.round((finishedSteps / Math.max(steps.length, 1)) * 100) : 100;

  useEffect(() => {
    // Starting the checks marks the first step as "checking" right away; the
    // rest of the updates arrive asynchronously as each check finishes.
    void executeChecks();
    return () => {
      abortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Copy the full Markdown report to the clipboard. */
  const handleCopyReport = useCallback(() => {
    const report = generateReport(resourceKind, resourceName, namespace, steps);
    void copy(report);
  }, [resourceKind, resourceName, namespace, steps, copy]);

  // Count steps by status for the summary bar.
  const summary = useMemo(() => {
    const passed = steps.filter((s) => s.status === "pass").length;
    const failed = steps.filter((s) => s.status === "fail").length;
    const warned = steps.filter((s) => s.status === "warn").length;
    const errored = steps.filter((s) => s.status === "error").length;
    return { passed, failed, warned, errored, total: steps.length };
  }, [steps]);

  const visible = steps.filter((s) => showPassed || isRunning || s.status !== "pass");
  const hiddenPassed = steps.length - visible.length;

  return (
    <section
      className="kg-card-flat overflow-hidden"
      aria-label={t("troubleshootPanel.troubleshoot", { resourceKind, resourceName })}
    >
      <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-border">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="kg-section-title">
            <Stethoscope className="h-4 w-4" aria-hidden="true" />
            {t("troubleshootPanel.checks")}
          </h2>
          {!isRunning && (
            <span className="flex items-center gap-3 text-xs">
              {summary.failed > 0 && (
                <span className="flex items-center gap-1 text-status-error">
                  <XCircle className="w-3.5 h-3.5" aria-hidden="true" /> {t("troubleshootPanel.failed", { failed: summary.failed })}
                </span>
              )}
              {summary.warned > 0 && (
                <span className="flex items-center gap-1 text-status-warning">
                  <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" /> {t("troubleshootPanel.n.warning", { count: summary.warned })}
                </span>
              )}
              {summary.passed > 0 && (
                <span className="flex items-center gap-1 text-status-success">
                  <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" /> {t("troubleshootPanel.passed2", { passed: summary.passed })}
                </span>
              )}
              {summary.errored > 0 && (
                <span className="flex items-center gap-1 text-content-tertiary">
                  <Info className="w-3.5 h-3.5" aria-hidden="true" /> {t("troubleshootPanel.n.error", { count: summary.errored })}
                </span>
              )}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={runChecks}
            disabled={isRunning}
            className="p-1.5 rounded-md transition-colors hover:bg-surface-secondary text-content-secondary hover:text-content disabled:opacity-50 disabled:cursor-not-allowed"
            aria-label={t("troubleshootPanel.reRunChecks")}
            title={t("troubleshootPanel.reRunAllChecks")}
          >
            <RotateCcw className={cn("w-4 h-4", isRunning && "animate-spin")} />
          </button>
          <button
            type="button"
            onClick={handleCopyReport}
            disabled={isRunning}
            className="p-1.5 rounded-md transition-colors hover:bg-surface-secondary text-content-secondary hover:text-content disabled:opacity-50 disabled:cursor-not-allowed"
            aria-label={t("troubleshootPanel.copyTroubleshootingReport")}
            title={t("troubleshootPanel.copyMarkdownReportTo")}
          >
            {copied ? <Check className="w-4 h-4 text-status-success" /> : <ClipboardCopy className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {isRunning && (
        <div className="h-1 bg-surface-secondary" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
          <div
            className="h-full bg-accent transition-all duration-300 ease-out"
            style={{ width: `${progress}%` }}
          />
        </div>
      )}

      <div>
        <ul className="divide-y divide-border" aria-label={t("troubleshootPanel.diagnosticSteps")}>
          {visible.map((step) => (
            <li key={step.id} className="group">
              {/* Step header - clickable to expand/collapse */}
              <button
                type="button"
                onClick={() => {
                  if (step.status !== "pending" && step.status !== "checking") {
                    toggleExpand(step.id);
                  }
                }}
                className={cn(
                  "w-full flex items-start gap-3 px-4 py-3 text-left transition-colors",
                  step.status !== "pending" && step.status !== "checking" && "hover:bg-surface-secondary/50 cursor-pointer",
                  step.expanded && "bg-surface-secondary/30",
                )}
                aria-expanded={step.expanded}
                disabled={step.status === "pending" || step.status === "checking"}
              >
                <StepIcon status={step.status} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-content">{step.title}</span>
                    {step.status !== "pending" && step.status !== "checking" && (
                      step.expanded
                        ? <ChevronDown className="w-3.5 h-3.5 text-content-tertiary" />
                        : <ChevronRight className="w-3.5 h-3.5 text-content-tertiary" />
                    )}
                  </div>
                  <p className="text-xs text-content-tertiary mt-0.5">{step.description}</p>
                </div>
              </button>

              {/* Expanded detail */}
              {step.expanded && step.detail && (
                <div className="px-4 pb-3 pl-12">
                  <pre className="text-xs text-content-secondary whitespace-pre-wrap break-words bg-surface-secondary/50 rounded-md p-3 border border-border/50 max-h-60 overflow-y-auto font-mono">
                    {step.detail}
                  </pre>
                  {step.action && (
                    <button
                      type="button"
                      onClick={step.action.onClick}
                      className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-accent bg-accent/10 hover:bg-accent/20 rounded-md transition-colors"
                    >
                      <ScrollText className="w-3.5 h-3.5" />
                      {step.action.label}
                    </button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>

      {!isRunning && (hiddenPassed > 0 || showPassed) && (
        <button
          type="button"
          onClick={() => setShowPassed(!showPassed)}
          className="w-full border-t border-border px-4 py-2 text-left text-xs text-accent hover:bg-surface-secondary/50"
        >
          {showPassed ? t("troubleshootPanel.hidePassed") : t("troubleshootPanel.showPassed", { count: hiddenPassed })}
        </button>
      )}
    </section>
  );
}
