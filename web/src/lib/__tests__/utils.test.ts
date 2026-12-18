// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { currentLocale, I18nProvider } from "@/i18n";

import { kindsText } from "../kinds-text";
import { ageSortValue, cn, ensureError, errorMessage, formatAge, formatBytes, formatClockTime, formatDuration, formatErrorForIssue, formatNumber, formatPercent, formatSpan, kindToRouteSection, namesWithMore, parseResourceStatus, pluralizeKind, resourceDetailHref, timeAgo, truncateMiddle } from "../utils";

// cn (clsx + tailwind-merge)
describe("cn", () => {
  it("merges class names", () => {
    expect(cn("px-2", "py-4")).toBe("px-2 py-4");
  });

  it("handles conditional classes via clsx syntax", () => {
    const isHidden = false;
    expect(cn("base", isHidden && "hidden", "flex")).toBe("base flex");
  });

  it("deduplicates conflicting Tailwind utilities", () => {
    // tailwind-merge should keep only the last conflicting class
    const result = cn("px-2", "px-4");
    expect(result).toBe("px-4");
  });

  it("returns empty string for no inputs", () => {
    expect(cn()).toBe("");
  });

  it("handles undefined and null gracefully", () => {
    expect(cn(undefined, null, "block")).toBe("block");
  });
});

// formatBytes
describe("formatBytes", () => {
  it("returns '0 B' for zero bytes", () => {
    expect(formatBytes(0)).toBe("0 B");
  });

  it("formats bytes below 1 KiB", () => {
    expect(formatBytes(512)).toBe("512 B");
  });

  it("formats kibibytes", () => {
    expect(formatBytes(1536)).toBe("1.5 KiB");
  });

  it("formats mebibytes", () => {
    expect(formatBytes(1048576)).toBe("1 MiB");
  });

  it("formats gibibytes", () => {
    expect(formatBytes(1073741824)).toBe("1 GiB");
  });

  it("formats tebibytes", () => {
    expect(formatBytes(1099511627776)).toBe("1 TiB");
  });

  it("respects custom decimal places", () => {
    expect(formatBytes(1536, 2)).toBe("1.5 KiB");
    expect(formatBytes(1587, 2)).toBe("1.55 KiB");
    expect(formatBytes(1587, 0)).toBe("2 KiB");
  });

  it("handles negative bytes with a leading minus", () => {
    expect(formatBytes(-1024)).toBe("-1 KiB");
    expect(formatBytes(-0)).toBe("0 B"); // -0 === 0
  });

  it("handles very large values", () => {
    // 5 PiB
    const pb5 = 5 * Math.pow(1024, 5);
    expect(formatBytes(pb5)).toBe("5 PiB");
  });

  it("clamps decimal to 0 when negative decimals are passed", () => {
    // decimals < 0 -> Math.max(0, decimals) -> 0
    expect(formatBytes(1536, -1)).toBe("2 KiB");
  });
});

// formatDuration
describe("formatDuration", () => {
  it("writes seconds as every duration is written", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(45)).toBe("45s");
    expect(formatDuration(100)).toBe("1m40s");
    expect(formatDuration(125)).toBe("2m5s");
    expect(formatDuration(3661)).toBe("1h1m");
    expect(formatDuration(3600)).toBe("1h");
    expect(formatDuration(90061)).toBe("25h");
    expect(formatDuration(86400 * 3)).toBe("3d");
  });

  it("returns '0s' for negative values and floors fractions", () => {
    expect(formatDuration(-10)).toBe("0s");
    expect(formatDuration(1.9)).toBe("1s");
  });
});

// formatAge
describe("ageSortValue", () => {
  it("puts newer times first when sorted ascending, and times it can't read last", () => {
    const keys = ["2026-01-01T00:00:00Z", undefined, "2026-10-01T00:00:00Z", "not a date"].map(ageSortValue);
    const order = [0, 1, 2, 3].sort((a, b) => keys[a]! - keys[b]!);
    expect(order.slice(0, 2)).toEqual([2, 0]);
    expect(keys[1]).toBe(Number.POSITIVE_INFINITY);
    expect(keys[3]).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("formatAge", () => {
  const ago = (ms: number) => formatAge(new Date(Date.now() - ms));
  const S = 1_000, M = 60 * S, H = 60 * M, D = 24 * H;

  it("is less precise the older a thing is, as kubectl shows ages", () => {
    expect(formatSpan(0)).toBe("0s");
    expect(ago(5 * S)).toBe("5s");
    // Past a minute, minutes and seconds: "for 1m40s", not "for 100s".
    expect(ago(M)).toBe("1m");
    expect(ago(100 * S)).toBe("1m40s");
    expect(ago(3 * M + 4 * S)).toBe("3m4s");
    expect(ago(52 * M + 2 * S)).toBe("52m");
    expect(ago(2 * H + 30 * M)).toBe("2h30m");
    expect(ago(H)).toBe("1h");
    expect(ago(D + 3 * H)).toBe("27h");
    expect(ago(3 * D + 3 * H)).toBe("3d3h");
    expect(ago(40 * D + 5 * H)).toBe("40d");
    expect(ago(800 * D)).toBe("2y70d");
  });

  it("accepts ISO string input", () => {
    expect(formatAge(new Date(Date.now() - H).toISOString())).toBe("1h");
  });

});

// truncateMiddle
describe("namesWithMore", () => {
  it("lists a few names and counts the rest", () => {
    expect(namesWithMore(["a", "b"])).toBe("a, b");
    expect(namesWithMore(["a", "b", "c", "d", "e", "f", "g"])).toBe("a, b, c, d, e and 2 more");
    expect(namesWithMore(["a", "b", "c"], 2)).toBe("a, b and 1 more");
  });
});

describe("truncateMiddle", () => {
  it("returns full string when shorter than maxLen", () => {
    expect(truncateMiddle("hello", 10)).toBe("hello");
  });

  it("returns full string when exactly maxLen", () => {
    expect(truncateMiddle("hello", 5)).toBe("hello");
  });

  it("truncates in the middle with ellipsis", () => {
    const result = truncateMiddle("very-long-name-hash-123abc", 20);
    expect(result.length).toBe(20);
    expect(result).toContain("…");
    // Preserves start and end
    expect(result.startsWith("very-")).toBe(true);
    expect(result.endsWith("3abc")).toBe(true);
  });

  it("handles empty string", () => {
    expect(truncateMiddle("", 10)).toBe("");
  });

  it("handles undefined/null", () => {
    expect(truncateMiddle(undefined as unknown as string, 10)).toBe("");
    expect(truncateMiddle(null as unknown as string, 10)).toBe("");
  });

  it("handles maxLen of 1", () => {
    const result = truncateMiddle("abcdef", 1);
    // With 1 char budget and 1 ellipsis, there's 0 chars to show
    expect(result.length).toBeLessThanOrEqual(1);
  });
});

// parseResourceStatus
describe("parseResourceStatus", () => {
  it("marks Running as success", () => {
    const res = parseResourceStatus("Running");
    expect(res.color).toBe("text-status-success");
    expect(res.label).toBe("Running");
  });

  it("marks Active/Available/Ready/Bound as success", () => {
    for (const s of ["Active", "Available", "Ready", "Bound"]) {
      expect(parseResourceStatus(s).color).toBe("text-status-success");
    }
  });

  it("marks Pending/Creating/Waiting/ContainerCreating as on its way (blue)", () => {
    for (const s of ["Pending", "Creating", "Waiting", "ContainerCreating"]) {
      expect(parseResourceStatus(s).color).toBe("text-status-info");
    }
  });

  it("marks Failed/Error/CrashLoopBackOff/ImagePullBackOff/ErrImagePull as error", () => {
    for (const s of ["Failed", "Error", "CrashLoopBackOff", "ImagePullBackOff", "ErrImagePull"]) {
      expect(parseResourceStatus(s).color).toBe("text-status-error");
    }
  });

  it("marks Succeeded/Completed as neutral", () => {
    for (const s of ["Succeeded", "Completed"]) {
      expect(parseResourceStatus(s).color).toBe("text-content-secondary");
    }
  });

  it("marks Terminating/Terminated as tertiary", () => {
    for (const s of ["Terminating", "Terminated"]) {
      expect(parseResourceStatus(s).color).toBe("text-content-tertiary");
    }
  });

  it("shows unknown statuses as plain text", () => {
    const res = parseResourceStatus("CustomStatus");
    expect(res.color).toBe("text-content-secondary");
    expect(res.label).toBe("CustomStatus");
  });

  it("handles empty/null/undefined status", () => {
    const empty = parseResourceStatus("");
    expect(empty.color).toBe("text-content-secondary");
    expect(empty.label).toBe("");

    const undef = parseResourceStatus(undefined as unknown as string);
    expect(undef.color).toBe("text-content-secondary");
  });

  it("is case-insensitive", () => {
    expect(parseResourceStatus("running").color).toBe("text-status-success");
    expect(parseResourceStatus("RUNNING").color).toBe("text-status-success");
  });
});

// pluralizeKind
describe("pluralizeKind", () => {
  it("pluralizes regular kinds", () => {
    expect(pluralizeKind("Pod")).toBe("pods");
    expect(pluralizeKind("Deployment")).toBe("deployments");
    expect(pluralizeKind("Service")).toBe("services");
    expect(pluralizeKind("ConfigMap")).toBe("configmaps");
  });

  it("handles irregular plurals", () => {
    expect(pluralizeKind("Ingress")).toBe("ingresses");
    expect(pluralizeKind("NetworkPolicy")).toBe("networkpolicies");
    expect(pluralizeKind("StorageClass")).toBe("storageclasses");
    expect(pluralizeKind("Endpoints")).toBe("endpoints");
  });

  it("handles kinds already ending in 's'", () => {
    expect(pluralizeKind("Endpoints")).toBe("endpoints");
  });

  it("handles -y -> -ies transformation", () => {
    expect(pluralizeKind("NetworkPolicy")).toBe("networkpolicies");
  });

  it("does NOT apply -y rule for -ey, -ay, -oy suffixes", () => {
    // "key" -> "keys" not "keies"
    expect(pluralizeKind("Key")).toBe("keys");
    // "gateway" -> "gateways"
    expect(pluralizeKind("Gateway")).toBe("gateways");
  });

  it("returns empty string for empty or falsy input", () => {
    expect(pluralizeKind("")).toBe("");
  });
});

// kindToRouteSection
describe("kindToRouteSection", () => {
  it("points a kind at its list under /resources", () => {
    const route = kindToRouteSection("Pod");
    expect(route).toEqual({ section: "resources/pods", path: "/resources/pods", label: "Pods" });
    expect(kindToRouteSection("Service")?.path).toBe("/resources/services");
    expect(kindToRouteSection("ClusterRole")?.section).toBe("resources/clusterroles");
  });

  it("accepts kind names, plurals and short names in any case", () => {
    expect(kindToRouteSection("POD")?.path).toBe("/resources/pods");
    expect(kindToRouteSection("deploy")?.path).toBe("/resources/deployments");
    expect(kindToRouteSection("persistentvolumeclaims")?.path).toBe("/resources/persistentvolumeclaims");
  });

  it("returns undefined for kinds the cluster doesn't serve", () => {
    expect(kindToRouteSection("CustomResource")).toBeUndefined();
  });
});

// formatNumber
describe("formatNumber", () => {
  it("formats small numbers with locale separators", () => {
    expect(formatNumber(1234)).toBe("1,234");
  });

  it("formats thousands as K", () => {
    expect(formatNumber(12345)).toBe("12.3K");
  });

  it("formats millions as M", () => {
    expect(formatNumber(1234567)).toBe("1.2M");
  });

  it("formats billions as B", () => {
    expect(formatNumber(1_500_000_000)).toBe("1.5B");
  });

  it("handles NaN and Infinity", () => {
    expect(formatNumber(NaN)).toBe("0");
    expect(formatNumber(Infinity)).toBe("0");
  });

  it("handles negative numbers", () => {
    expect(formatNumber(-1_500_000)).toBe("-1.5M");
  });

  it("forceCompact for small numbers", () => {
    expect(formatNumber(5000, true)).toBe("5.0K");
  });
});

// formatPercent
describe("formatPercent", () => {
  it("formats with default 1 decimal", () => {
    expect(formatPercent(0.824)).toBe("82.4%");
  });

  it("formats with 0 decimals", () => {
    expect(formatPercent(0.824, 0)).toBe("82%");
  });

  it("handles 0", () => {
    expect(formatPercent(0)).toBe("0.0%");
  });

  it("handles 1", () => {
    expect(formatPercent(1)).toBe("100.0%");
  });
});

const inLocale = (locale: string) => createElement(I18nProvider, { locale, children: createElement("span") });

describe("formatting in the UI language", () => {
  // Loading a language's messages can take a while on a busy machine.
  afterEach(async () => {
    render(inLocale("en"));
    await waitFor(() => expect(currentLocale()).toBe("en"), { timeout: 15_000 });
  }, 20_000);

  it("uses the language's separators and clock", { timeout: 40_000 }, async () => {
    render(inLocale("de"));
    await waitFor(() => expect(currentLocale()).toBe("de"), { timeout: 15_000 });
    expect(formatNumber(1234)).toBe("1.234");
    expect(formatNumber(12345)).toBe("12,3K");
    expect(formatClockTime(new Date("2026-01-15T14:30:45"), false)).toBe("14:30:45");

    render(inLocale("ja"));
    await waitFor(() => expect(currentLocale()).toBe("ja"), { timeout: 15_000 });
    expect(formatClockTime(new Date("2026-01-15T14:30:45"), true)).toBe("午後2:30:45");
  });

  // Up to three, Intl's list wrote "Pod、Deployment和Job"; past that, ", " joined them.
  it("separates a list's names as the language does, past three too", { timeout: 40_000 }, async () => {
    render(inLocale("zh"));
    await waitFor(() => expect(currentLocale()).toBe("zh"), { timeout: 15_000 });
    expect(namesWithMore(["a", "b", "c"], 2)).not.toContain(", ");
    expect(namesWithMore(["a", "b", "c"], 2).startsWith("a、b")).toBe(true);
    expect(kindsText(["Pod", "Deployment", "Job", "CronJob"]).startsWith("Pod、Deployment")).toBe(true);
    render(inLocale("de"));
    await waitFor(() => expect(currentLocale()).toBe("de"), { timeout: 15_000 });
    expect(namesWithMore(["a", "b", "c"], 2).startsWith("a, b")).toBe(true);
  });
});

// formatClockTime
describe("formatClockTime", () => {
  it("formats in 24h mode", () => {
    const date = new Date("2026-01-15T14:30:45");
    const result = formatClockTime(date, false);
    expect(result).toContain("14");
    expect(result).toContain("30");
  });

  it("formats in 12h mode", () => {
    const date = new Date("2026-01-15T14:30:45");
    const result = formatClockTime(date, true);
    expect(result).toMatch(/2:30|PM/i);
  });

  it("leaves out the seconds when asked", () => {
    const date = new Date("2026-01-15T09:05:45");
    expect(formatClockTime(date, false, false)).toBe("09:05");
    expect(formatClockTime(date, true, false)).toMatch(/^9:05\s?AM$/);
  });
});

// getRouteSection

// ensureError
describe("ensureError", () => {
  it("returns Error as-is", () => {
    const err = new Error("test");
    expect(ensureError(err)).toBe(err);
  });

  it("wraps string into Error", () => {
    const err = ensureError("string error");
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("string error");
  });

  it("wraps other types into Error", () => {
    const err = ensureError(42);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("42");
  });

  it("wraps null into Error", () => {
    const err = ensureError(null);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("null");
  });
});

// errorMessage
describe("errorMessage", () => {
  it("extracts Error.message", () => {
    expect(errorMessage(new Error("something failed"))).toBe("something failed");
  });

  it("passes string through", () => {
    expect(errorMessage("plain string")).toBe("plain string");
  });

  it("stringifies other types", () => {
    expect(errorMessage(42)).toBe("42");
  });
});

// formatErrorForIssue
describe("formatErrorForIssue", () => {
  it("formats a basic Error", () => {
    const result = formatErrorForIssue(new Error("Something broke"));
    expect(result).toContain("### Error Report");
    expect(result).toContain("**Message:** Something broke");
    expect(result).toContain("**Time:**");
  });

  it("delegates to toIssueReport when available", () => {
    const err = {
      toIssueReport: () => "custom report",
    };
    expect(formatErrorForIssue(err)).toBe("custom report");
  });

  it("includes API error fields", () => {
    const err = {
      status: 403,
      statusText: "Forbidden",
      errorCode: "forbidden",
      requestId: "req-123",
      source: "cluster_handlers.go:42",
      detail: "RBAC denied",
      message: "Access denied",
    };
    const result = formatErrorForIssue(err);
    expect(result).toContain("**Status:** 403 Forbidden");
    expect(result).toContain("**Error:** forbidden");
    expect(result).toContain("**Request ID:** `req-123`");
    expect(result).toContain("**Source:** `cluster_handlers.go:42`");
    expect(result).toContain("**Detail:** RBAC denied");
  });

  it("formats a string error", () => {
    const result = formatErrorForIssue("oops");
    expect(result).toContain("**Message:** oops");
  });
});

// parseResourceStatus - additional edge cases
describe("parseResourceStatus edge cases", () => {
  it("handles Evicted status", () => {
    const result = parseResourceStatus("Evicted");
    expect(result.label).toBe("Evicted");
    expect(result.color).toBe("text-status-error");
  });

  it("handles OOMKilled status", () => {
    const result = parseResourceStatus("OOMKilled");
    expect(result.label).toBe("OOMKilled");
    expect(result.color).toBe("text-status-error");
  });

  it("handles Unknown status", () => {
    const result = parseResourceStatus("Unknown");
    expect(result.label).toBe("Unknown");
    expect(result.color).toBe("text-status-warning");
  });
});

describe("resourceDetailHref", () => {
  it("builds /resources addresses, without a namespace for cluster-scoped kinds", () => {
    expect(resourceDetailHref("Pod", "shop", "web-1")).toBe("/resources/pods/shop/web-1");
    expect(resourceDetailHref("Node", undefined, "n1")).toBe("/resources/nodes/n1");
    expect(resourceDetailHref("Namespace", "", "shop")).toBe("/resources/namespaces/shop");
    expect(resourceDetailHref("node", "_", "n1")).toBe("/resources/nodes/n1");
  });
});

describe("timeAgo", () => {
  it("says how long ago in the largest unit", () => {
    const now = Date.parse("2026-10-06T12:00:00Z");
    vi.useFakeTimers({ now });
    try {
      expect(timeAgo(undefined)).toBe("-");
      expect(timeAgo("2026-10-06T11:59:30Z")).toBe("just now");
      expect(timeAgo("2026-10-06T11:57:00Z")).toBe("3m ago");
      expect(timeAgo("2026-10-06T09:59:00Z")).toBe("2h ago");
      expect(timeAgo("2026-10-03T12:00:00Z")).toBe("3d ago");
    } finally {
      vi.useRealTimers();
    }
  });

  // Go's zero time read "739903d ago", a date it couldn't read "NaNd ago".
  it("says nothing for Go's zero time or a date it can't read", () => {
    expect(timeAgo("0001-01-01T00:00:00Z")).toBe("-");
    expect(timeAgo("not a date")).toBe("-");
  });
});
