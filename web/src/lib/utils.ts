// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Utility functions. */
import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

import { currentLocale, t } from "@/i18n";
import { hrefFor, listHref } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { formatTime } from "@/lib/date-format";
import { listSeparator } from "@/lib/kinds-text";
/**
 * Merge Tailwind CSS classes with clsx + tailwind-merge.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * A file's size, in powers of 1024 (KiB, MiB). Quantities of memory and
 * storage are formatMemory's (lib/quantity), as Kubernetes writes them.
 * @example formatBytes(1536) => "1.5 KiB"
 */
export function formatBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes)) return "0 B";
  if (bytes === 0) return "0 B";
  const sign = bytes < 0 ? "-" : "";
  bytes = Math.abs(bytes);
  const k = 1024;
  const dm = Math.max(0, decimals);
  const sizes = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
  return `${sign}${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

/**
 * Format large numbers compactly with K/M/B suffixes, in the UI language's
 * digits and separators.
 * @example formatNumber(1234) => "1,234" (German: "1.234")
 * @example formatNumber(12345) => "12.3K" (German: "12,3K")
 * @example formatNumber(1234567) => "1.2M"
 */
export function formatNumber(n: number, forceCompact = false): string {
  if (!Number.isFinite(n)) return "0";
  const locale = currentLocale();
  const abs = Math.abs(n);
  const short = (v: number, unit: string) =>
    `${v.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}${unit}`;
  if (!forceCompact && abs < 10_000) {
    return n.toLocaleString(locale);
  }
  if (abs >= 1_000_000_000) return short(n / 1_000_000_000, "B");
  if (abs >= 1_000_000) return short(n / 1_000_000, "M");
  if (abs >= 1_000) return short(n / 1_000, "K");
  return n.toLocaleString(locale);
}

/**
 * Format a decimal as a percentage string.
 * @example formatPercent(0.824) => "82.4%"
 * @example formatPercent(0.824, 0) => "82%"
 */
export function formatPercent(value: number, decimals = 1): string {
  return `${(value * 100).toFixed(decimals)}%`;
}

/**
 * How long something lasted or has lasted, the one way the app writes a
 * duration: at most two units with no space ("45s", "1m40s", "52m",
 * "1h35m", "27h", "3d3h", "40d"), the longer the less precise, as kubectl
 * writes ages. Negative spans are 0s.
 * @example formatSpan(100_000) => "1m40s"
 */
export function formatSpan(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(sec / 60);
  const hours = Math.floor(sec / 3600);
  const days = Math.floor(sec / 86400);
  const both = (a: number, ua: string, b: number, ub: string) => (b > 0 ? `${a}${ua}${b}${ub}` : `${a}${ua}`);
  if (sec < 60) return `${sec}s`;
  if (min < 10) return both(min, "m", sec % 60, "s");
  if (min < 60) return `${min}m`;
  // kubectl says 150m up to three hours; 2h30m reads easier.
  if (hours < 8) return both(hours, "h", min % 60, "m");
  if (hours < 48) return `${hours}h`;
  if (days < 8) return both(days, "d", hours % 24, "h");
  if (days < 365 * 2) return `${days}d`;
  const years = Math.floor(days / 365);
  return years < 8 ? both(years, "y", days % 365, "d") : `${years}y`;
}

/**
 * A duration given in seconds, as formatSpan writes it.
 * @example formatDuration(3661) => "1h1m"
 */
export function formatDuration(seconds: number): string {
  return formatSpan(seconds * 1000);
}

/**
 * How old something is, as formatSpan writes durations (e.g. "2d3h", "45m",
 * "12s"); "-" for a date that can't be read.
 * @example formatAge("2026-02-28T10:00:00Z") => "2d5h"
 */
export function formatAge(dateStr: string | Date): string {
  const date = typeof dateStr === "string" ? new Date(dateStr) : dateStr;
  if (Number.isNaN(date.getTime())) return "-";
  return formatSpan(Date.now() - date.getTime());
}

/**
 * An Age column's sort key, as the kinds' lists sort theirs: ascending is
 * newest first, and a time missing or unreadable goes last. A number for
 * every row, since a table compares mixed keys as strings.
 */
export function ageSortValue(dateStr: string | undefined): number {
  const ms = dateStr ? Date.parse(dateStr) : Number.NaN;
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : -ms;
}

/**
 * How long ago a time was, in its largest unit: "3m ago", "2h ago", "just
 * now"; "-" for one it can't read, or Go's zero time (0001-01-01) of a time
 * the server didn't know.
 */
export function timeAgo(iso: string | undefined): string {
  if (!iso) return "-";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime()) || at.getUTCFullYear() < 1970) return "-";
  const diff = Date.now() - at.getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return t("common.justNow");
  if (mins < 60) return t("common.ago", { age: `${mins}m` });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t("common.ago", { age: `${hours}h` });
  const days = Math.floor(hours / 24);
  return t("common.ago", { age: `${days}d` });
}

/**
 * Format a Date as a time-only string (HH:MM:SS) in the UI language,
 * respecting the user's 12h / 24h preference. Use this everywhere a clock
 * or timestamp is shown.
 *
 * @param date    - The Date to format (defaults to `new Date()`).
 * @param hour12  - `true` for 12-hour (AM/PM), `false` for 24-hour.
 *                  Mirrors the `TimeFormat` store value: `"12h"` -> true,
 *                  `"24h"` -> false.
 * @param seconds - `false` for hours and minutes only, as on chart axes.
 */
export function formatClockTime(date: Date, hour12: boolean, seconds = true): string {
  return formatTime(date, { hour12, seconds });
}

/**
 * Truncate a string in the middle, preserving start and end.
 * @example truncateMiddle("very-long-name-hash-123abc", 20) => "very-lo…sh-123abc"
 */
export function truncateMiddle(str: string, maxLen: number): string {
  if (!str || str.length <= maxLen) return str ?? "";
  const ellipsis = "…";
  const charsToShow = maxLen - ellipsis.length;
  const front = Math.ceil(charsToShow / 2);
  const back = Math.floor(charsToShow / 2);
  return str.slice(0, front) + ellipsis + str.slice(str.length - back);
}

/**
 * The first `shown` names, separated as the UI language separates a list's
 * items, and how many more there are.
 * @example namesWithMore(["a", "b", "c"], 2) => "a, b and 1 more"
 */
export function namesWithMore(names: readonly string[], shown = 5): string {
  const head = names.slice(0, shown).join(listSeparator());
  return names.length > shown ? t("common.andMore", { list: head, count: names.length - shown }) : head;
}

/** Display properties for a Kubernetes resource status badge. */
interface ResourceStatusDisplay {
  readonly color: string;
  readonly bgColor: string;
  readonly label: string;
}

/**
 * Map a pod/deployment status string to Tailwind color classes for display.
 *
 * @param status - The raw status string from the Kubernetes API.
 * @returns A {@link ResourceStatusDisplay} with color and label information.
 */
export function parseResourceStatus(status: string): ResourceStatusDisplay {
  if (!status) return { color: "text-content-secondary", bgColor: "bg-surface-inset", label: status ?? "" };
  const s = status.toLowerCase();
  // Nodes, as kubectl get nodes shows them.
  if (s === "ready,schedulingdisabled") {
    return { color: "text-status-warning", bgColor: "bg-status-warning-muted", label: status };
  }
  if (s === "notready,schedulingdisabled") {
    return { color: "text-status-error", bgColor: "bg-status-error-muted", label: status };
  }

  if (s === "running" || s === "active" || s === "available" || s === "ready" || s === "bound" || s === "normal" || s === "deployed" || s === "healthy" || s === "valid" || s === "synced") {
    return { color: "text-status-success", bgColor: "bg-status-success-muted", label: status };
  }
  // Blue is for something on its way; amber for something worth a look.
  if (s === "pending" || s === "creating" || s === "waiting" || s === "containercreating" || s === "progressing") {
    return { color: "text-status-info", bgColor: "bg-status-info-muted", label: status };
  }
  if (s === "released" || s === "cordoned" || s === "paused" || s === "expiring-soon" || s === "outofsync") {
    return { color: "text-status-warning", bgColor: "bg-status-warning-muted", label: status };
  }
  if (
    s === "failed" ||
    s === "error" ||
    s === "crashloopbackoff" ||
    s === "imagepullbackoff" ||
    s === "errimagepull" ||
    s === "notready" ||
    s === "lost" ||
    s === "degraded" ||
    s === "expired"
  ) {
    return { color: "text-status-error", bgColor: "bg-status-error-muted", label: status };
  }
  // Finished work is neither good news nor bad.
  if (s === "succeeded" || s === "completed") {
    return { color: "text-content-secondary", bgColor: "bg-surface-inset", label: status };
  }
  if (s === "terminating" || s === "terminated") {
    return { color: "text-content-tertiary", bgColor: "bg-surface-inset", label: status };
  }
  if (s === "unknown" || s === "warning") {
    return { color: "text-status-warning", bgColor: "bg-status-warning-muted", label: status };
  }
  if (s === "evicted" || s === "oomkilled") {
    return { color: "text-status-error", bgColor: "bg-status-error-muted", label: status };
  }
  return { color: "text-content-secondary", bgColor: "bg-surface-inset", label: status };
}

/**
 * Irregular plural forms for Kubernetes resource kinds.
 * Extracted to module scope so the record is allocated once.
 */
const KIND_IRREGULAR_PLURALS: Readonly<Record<string, string>> = {
  ingress: "ingresses",
  networkpolicy: "networkpolicies",
  storageclass: "storageclasses",
  endpoints: "endpoints",
  resourcequota: "resourcequotas",
  limitrange: "limitranges",
  poddisruptionbudget: "poddisruptionbudgets",
  horizontalpodautoscaler: "horizontalpodautoscalers",
  customresourcedefinition: "customresourcedefinitions",
  priorityclass: "priorityclasses",
  ingressclass: "ingressclasses",
  runtimeclass: "runtimeclasses",
};

/**
 * Pluralize a Kubernetes resource kind to its API path segment.
 * Handles all standard irregular plurals.
 * @example pluralizeKind("Ingress") => "ingresses"
 * @example pluralizeKind("NetworkPolicy") => "networkpolicies"
 * @example pluralizeKind("Pod") => "pods"
 */
export function pluralizeKind(kind: string): string {
  if (!kind) return "";
  const k = kind.toLowerCase();
  if (KIND_IRREGULAR_PLURALS[k]) return KIND_IRREGULAR_PLURALS[k];
  if (k.endsWith("s")) return k;
  if (k.endsWith("y") && !k.endsWith("ey") && !k.endsWith("ay") && !k.endsWith("oy")) {
    return `${k.slice(0, -1)  }ies`;
  }
  return `${k  }s`;
}

/**
 * Where a kind's list lives and what it's called: { section: "resources/pods",
 * path: "/resources/pods", label: "Pods" }. Detail pages are
 * `/${section}/${namespace}/${name}`; "_" as the namespace is accepted for
 * cluster-scoped objects and redirects.
 *
 * @returns The route mapping, or `undefined` for a kind the cluster doesn't serve.
 */
export function kindToRouteSection(
  kind: string,
): { section: string; path: string; label: string } | undefined {
  const k = currentRegistry().resolve(kind);
  if (!k) return undefined;
  return { section: `resources/${k.id}`, path: listHref(k), label: k.label() };
}

/** The detail page of an object: /resources/pods/shop/web-1, /resources/nodes/n1. */
export function resourceDetailHref(kind: string, namespace: string | undefined, name: string): string {
  return hrefFor({ kind, namespace: namespace === "_" ? undefined : namespace, name })
    ?? `/resources/${encodeURIComponent(kind.toLowerCase())}/${namespace && namespace !== "_" ? `${encodeURIComponent(namespace)}/` : ""}${encodeURIComponent(name)}`;
}

/**
 * Wraps unknown thrown values into proper `Error` instances.
 *
 * @param value - The caught value (may be anything).
 * @returns An `Error` instance.
 */
export function ensureError(value: unknown): Error {
  if (value instanceof Error) return value;
  if (typeof value === "string") return new Error(value);
  return new Error(String(value));
}

/**
 * Extract a user-friendly error message from an unknown error value.
 *
 * If the error is an `ApiError` (imported lazily to avoid circular deps),
 * returns the server message. Otherwise falls back to `Error.message` or `String()`.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    // ApiError instances set their `message` to the server's human-readable message.
    return error.message;
  }
  if (typeof error === "string") return error;
  return String(error);
}

/**
 * Format an error into a compact string suitable for GitHub issue reports.
 *
 * Extracts structured fields from API errors (request ID, source location,
 * error code) so users can paste traceable details into bug reports and
 * developers can jump directly to the relevant code.
 *
 * @returns A multi-line Markdown string with all available diagnostic info.
 */
export function formatErrorForIssue(error: unknown): string {
  // Lazy check for ApiError shape (avoids importing api.ts which creates circular deps).
  const apiErr = error as {
    status?: number;
    statusText?: string;
    errorCode?: string;
    requestId?: string;
    source?: string;
    detail?: string;
    serverMessage?: string;
    message?: string;
    toIssueReport?: () => string;
  };

  if (typeof apiErr?.toIssueReport === "function") {
    return apiErr.toIssueReport();
  }

  const lines = ["### Error Report", ""];
  if (apiErr?.status) lines.push(`**Status:** ${apiErr.status} ${apiErr.statusText ?? ""}`);
  if (apiErr?.errorCode) lines.push(`**Error:** ${apiErr.errorCode}`);
  lines.push(`**Message:** ${error instanceof Error ? error.message : String(error)}`);
  if (apiErr?.requestId) lines.push(`**Request ID:** \`${apiErr.requestId}\``);
  if (apiErr?.source) lines.push(`**Source:** \`${apiErr.source}\``);
  if (apiErr?.detail) lines.push(`**Detail:** ${apiErr.detail}`);
  lines.push("", `**Time:** ${new Date().toISOString()}`);
  return lines.join("\n");
}

/**
 * Detect macOS / iOS for keyboard shortcut display (⌘ vs Ctrl).
 *
 * Prefers the modern `navigator.userAgentData.platform` API, falls back
 * to `navigator.userAgent` (since `navigator.platform` is deprecated and
 * returns empty string in some browsers).
 */
export const isMac = typeof navigator !== "undefined" && (
  (navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData?.platform === "macOS"
  || /Mac|iPod|iPhone|iPad/.test(navigator.userAgent)
);

/** Detect Windows, as isMac does macOS: for commands to copy, which PowerShell runs there. */
export const isWindows = typeof navigator !== "undefined" && (
  (navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData?.platform === "Windows"
  || /Windows/.test(navigator.userAgent)
);

/** Whether this is Firefox, which keeps Ctrl+Shift+P (⌘⇧P on a Mac) for a private window whatever a page does. */
export const isFirefox = typeof navigator !== "undefined" && /Firefox\//.test(navigator.userAgent);

/**
 * How this browser installs a site as an app with a window of its own:
 * Share › Add to Home Screen on an iPhone or iPad (whose Safari gives a
 * Mac's user agent, with touch), the menu on Android, File › Add to Dock in
 * Safari on a Mac, not at all in Firefox on a computer, and otherwise the
 * browser's own offer (Chrome and Edge).
 */
export type InstallWay = "homeScreen" | "android" | "dock" | "firefox" | "browser";

export function installWay(
  userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent,
  touchPoints = typeof navigator === "undefined" ? 0 : navigator.maxTouchPoints ?? 0,
): InstallWay {
  if (/iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1)) return "homeScreen";
  if (/Android/.test(userAgent)) return "android";
  if (/Firefox\//.test(userAgent)) return "firefox";
  if (/Macintosh/.test(userAgent) && /Safari\//.test(userAgent) && !/Chrome\/|Chromium\/|Edg\//.test(userAgent)) return "dock";
  return "browser";
}
