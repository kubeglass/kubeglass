// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Kubernetes resource quantities ("250m", "64Mi", "1.5G") and how KubeGlass
 * prints them: CPU in millicores or cores, memory and storage in Ki, Mi, Gi
 * and Ti, as Kubernetes writes them. File sizes are formatBytes's (lib/utils).
 */
import { t } from "@/i18n";

const QUANTITY = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(n|u|m|Ki|Mi|Gi|Ti|Pi|Ei|k|K|M|G|T|P|E)?$/;
const FACTOR: Record<string, number> = {
  k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
  Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60,
};
// Divided, not multiplied by 1e-3: "1900m" is 1.9, not 1.9000000000000001.
const DIVISOR: Record<string, number> = { n: 1e9, u: 1e6, m: 1e3 };

/**
 * Any Kubernetes quantity as a plain number: "500m" is 0.5 (cores),
 * "1Gi" is 1073741824 (bytes); undefined if it doesn't parse.
 */
export function quantityValue(q: unknown): number | undefined {
  if (typeof q === "number") return q;
  if (typeof q !== "string") return undefined;
  const m = QUANTITY.exec(q.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return undefined;
  const unit = m[2];
  return !unit ? n : DIVISOR[unit] ? n / DIVISOR[unit] : n * FACTOR[unit]!;
}

const trimTo = (n: number, digits: number) => String(Number(n.toFixed(digits)));

/**
 * CPU in millicores below one core ("250m"), in cores from one up ("1.5
 * cores"), so no amount is a bare number. Under 10m whole millicores lose
 * the value, so a tenth of one stays: 0.4m isn't 0m, nor 1.5m 2m.
 */
export function formatCores(cores: number): string {
  if (cores !== 0 && Math.abs(cores) < 0.01) return `${Number((cores * 1000).toPrecision(2))}m`;
  if (Math.abs(cores) < 1) return `${Math.round(cores * 1000)}m`;
  const value = trimTo(cores, 2);
  return t("quantity.cores", { count: Number(value), value });
}

const BYTE_UNITS = [["Ti", 2 ** 40], ["Gi", 2 ** 30], ["Mi", 2 ** 20], ["Ki", 2 ** 10]] as const;

/** Memory and storage as Kubernetes writes them: whole Ki and Mi, Gi and Ti to one decimal ("512Mi", "15.6Gi"). */
export function formatMemory(bytes: number): string {
  if (bytes === 0) return "0";
  const u = BYTE_UNITS.find(([, size]) => Math.abs(bytes) >= size);
  if (!u) return `${Math.round(bytes)}B`;
  const n = bytes / u[1];
  return `${u[0] === "Ki" || u[0] === "Mi" ? Math.round(n) : trimTo(n, 1)}${u[0]}`;
}

/**
 * Memory and storage a spec asks for (a request, a limit, a quota), in the
 * largest unit from Mi up that holds it exactly, as kubectl writes it:
 * 2000Mi stays 2000Mi, where formatMemory's 2Gi would be another amount
 * (2048Mi), and 8Gi stays 8Gi. One that isn't a whole Mi, such as one in Ki
 * or in decimal units, is rounded as formatMemory rounds.
 */
export function formatSpecMemory(bytes: number): string {
  const exact = BYTE_UNITS.find(([unit, size]) => unit !== "Ki" && bytes !== 0 && bytes % size === 0);
  return exact ? `${bytes / exact[1]}${exact[0]}` : formatMemory(bytes);
}

/** Memory in use, in whole Mi as kubectl top prints it ("1065Mi"); under 1Mi as formatMemory writes it. */
export function formatMemoryUsage(bytes: number): string {
  return Math.abs(bytes) < 2 ** 20 ? formatMemory(bytes) : `${Math.round(bytes / 2 ** 20)}Mi`;
}

/**
 * A quantity in its unit: cores as formatCores writes them, bytes as
 * formatSpecMemory does, counts as numbers; what doesn't parse as written.
 * Bytes that formatSpecMemory would round to another amount (1G, 500M,
 * 1536Ki) are written as the quantity is, as kubectl describe does.
 */
export function formatAmount(unit: "cores" | "bytes" | "count", q: string): string {
  const n = quantityValue(q);
  if (n === undefined) return q;
  switch (unit) {
    case "cores":
      return formatCores(n);
    case "bytes": {
      const text = formatSpecMemory(n);
      return quantityValue(text) === n ? text : q.trim();
    }
    default:
      return Number.isInteger(n) ? String(n) : q;
  }
}
