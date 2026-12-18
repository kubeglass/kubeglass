// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The values of a Secret or a ConfigMap as an editor holds them: decoded,
 * one row per key. A value that is UTF-8 text is edited as text; anything
 * else (a keystore, a gzip file) stays bytes, shown by its size, so it is
 * never turned into mojibake and written back changed. Saving encodes the
 * rows back: a Secret's data in base64, a ConfigMap's text in data and its
 * bytes in binaryData.
 */

export type ConfigKind = "secret" | "configmap";

/** A value: text, or bytes that aren't text. */
export type ConfigValue =
  | { kind: "text"; text: string; /** Its lines ended in CRLF; saving puts the CRs back. */ crlf?: boolean }
  | { kind: "binary"; bytes: Uint8Array; /** A ConfigMap's text a text box can't hold as it is, saved as text again. */ asText?: boolean };

export interface ValueRow {
  /** Stable while the key is renamed. */
  id: number;
  key: string;
  /** The key when the editor opened; undefined for a key added since. */
  original?: string;
  value: ConfigValue;
}

/** The object's values as the editor opens them, by key. */
export type ValueMap = ReadonlyMap<string, ConfigValue>;

export function base64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  // In pieces: String.fromCharCode takes only so many arguments.
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const utf8 = new TextEncoder();
/** Back to the string it was encoded from, a byte order mark included. */
const fromUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * bytes as text when they are UTF-8 a text box can hold as it is: no NUL,
 * and every CR part of a CRLF line end (a text box keeps only the LF).
 */
export function decodeValue(bytes: Uint8Array): ConfigValue {
  let text: string;
  try {
    // ignoreBOM keeps a byte order mark, so it is written back.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { kind: "binary", bytes };
  }
  if (text.includes("\0")) return { kind: "binary", bytes };
  if (!text.includes("\r")) return { kind: "text", text };
  const lf = text.replace(/\r\n/g, "\n");
  // A CR that doesn't end a line, or line ends of both kinds, wouldn't survive.
  if (lf.includes("\r") || /(^|[^\r])\n/.test(text)) return { kind: "binary", bytes };
  return { kind: "text", text: lf, crlf: true };
}

export function valueBytes(v: ConfigValue): Uint8Array {
  if (v.kind === "binary") return v.bytes;
  return utf8.encode(v.crlf ? v.text.replace(/\n/g, "\r\n") : v.text);
}

/** The bytes of a value, in the size it would be saved with. */
export function valueSize(v: ConfigValue): number {
  return valueBytes(v).length;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export function sameValue(a: ConfigValue, b: ConfigValue): boolean {
  if (a.kind === "text" && b.kind === "text") return a.text === b.text && !!a.crlf === !!b.crlf;
  return sameBytes(valueBytes(a), valueBytes(b));
}

/** What an object with data (and a ConfigMap's binaryData) holds, decoded. */
export interface ConfigObject {
  data?: Record<string, string>;
  binaryData?: Record<string, string>;
}

/** The values of a Secret (data in base64) or a ConfigMap (data as text, binaryData in base64). */
export function valuesOf(kind: ConfigKind, obj: ConfigObject): ValueMap {
  const values = new Map<string, ConfigValue>();
  for (const [key, v] of Object.entries(obj.data ?? {})) {
    if (kind === "secret") {
      values.set(key, decodeValue(base64ToBytes(v)));
      continue;
    }
    const value = decodeValue(utf8.encode(v));
    values.set(key, value.kind === "binary" ? { ...value, asText: true } : value);
  }
  for (const [key, v] of Object.entries(obj.binaryData ?? {})) values.set(key, { kind: "binary", bytes: base64ToBytes(v) });
  return values;
}

export function rowsOf(values: ValueMap): ValueRow[] {
  return [...values].map(([key, value], i) => ({ id: i + 1, key, original: key, value }));
}

/**
 * The fields to save: a Secret's data in base64 (never stringData, so the
 * stored object keeps its shape), or a ConfigMap's data and binaryData.
 * A field without keys is left out.
 */
export function encodeRows(kind: ConfigKind, rows: readonly ValueRow[]): { data?: Record<string, string>; binaryData?: Record<string, string> } {
  const data: Record<string, string> = {};
  const binaryData: Record<string, string> = {};
  for (const { key, value } of rows) {
    if (kind === "secret") data[key] = bytesToBase64(valueBytes(value));
    else if (value.kind === "text" || value.asText) data[key] = fromUtf8.decode(valueBytes(value));
    else binaryData[key] = bytesToBase64(value.bytes);
  }
  return {
    ...(Object.keys(data).length > 0 && { data }),
    ...(Object.keys(binaryData).length > 0 && { binaryData }),
  };
}

/** The object to apply: obj with its values replaced by rows. */
export function withRows<T extends ConfigObject & { stringData?: unknown }>(kind: ConfigKind, obj: T, rows: readonly ValueRow[]): T {
  const next: T = { ...obj };
  delete next.data;
  delete next.binaryData;
  delete next.stringData;
  return { ...next, ...encodeRows(kind, rows) };
}

/** Where kubectl apply keeps the object as it was last applied, values included. */
export const LAST_APPLIED = "kubectl.kubernetes.io/last-applied-configuration";

/**
 * A Secret's last-applied-configuration with the values rows save, so a
 * value changed to rotate it doesn't stay readable there. The keys it
 * lists keep their place (data, or stringData for text); a key renamed in
 * rows is renamed there and a removed one goes. Keys it doesn't list
 * (added since, with kubectl edit or here) aren't added, so the next
 * kubectl apply treats them as it would have. Undefined when the
 * annotation isn't one kubectl wrote, or nothing in it changes.
 */
export function lastAppliedWithRows(annotation: string, initial: ValueMap, rows: readonly ValueRow[]): string | undefined {
  const isMap = (v: unknown): v is Record<string, string> => typeof v === "object" && v !== null && !Array.isArray(v);
  let applied: unknown;
  try {
    applied = JSON.parse(annotation);
  } catch {
    return undefined;
  }
  // Shown redacted, it isn't the real one: the server puts that back.
  if (!isMap(applied) || annotation.includes("REDACTED")) return undefined;
  const byOriginal = new Map(rows.flatMap((r) => (r.original === undefined ? [] : [[r.original, r] as const])));
  const removed = new Set([...initial.keys()].filter((k) => !byOriginal.has(k)));
  const data: Record<string, string> = {};
  const stringData: Record<string, string> = {};
  for (const [key, value] of Object.entries(isMap(applied.data) ? applied.data : {})) {
    const row = byOriginal.get(key);
    if (row) data[row.key] = bytesToBase64(valueBytes(row.value));
    else if (!removed.has(key)) data[key] = value;
  }
  for (const [key, value] of Object.entries(isMap(applied.stringData) ? applied.stringData : {})) {
    const row = byOriginal.get(key);
    // Text stays text; bytes can only be data.
    if (row?.value.kind === "text") stringData[row.key] = fromUtf8.decode(valueBytes(row.value));
    else if (row) data[row.key] = bytesToBase64(valueBytes(row.value));
    else if (!removed.has(key)) stringData[key] = value;
  }
  const next: Record<string, unknown> = { ...applied };
  if (isMap(applied.data) || Object.keys(data).length > 0) next.data = data;
  if (isMap(applied.stringData)) next.stringData = stringData;
  if (JSON.stringify(next) === JSON.stringify(applied)) return undefined;
  // kubectl ends it with a newline.
  return JSON.stringify(next) + (annotation.endsWith("\n") ? "\n" : "");
}

/** What Kubernetes takes as a key: letters, digits, "-", "_" and ".", up to 253 of them. */
const KEY = /^[-._a-zA-Z0-9]+$/;

export type KeyProblem = "empty" | "invalid" | "dot" | "long" | "duplicate";

/** What is wrong with each row's key, by row id. */
export function keyProblems(rows: readonly ValueRow[]): Map<number, KeyProblem> {
  const problems = new Map<number, KeyProblem>();
  const seen = new Map<string, number>();
  for (const row of rows) {
    const key = row.key;
    if (key === "") problems.set(row.id, "empty");
    else if (key.length > 253) problems.set(row.id, "long");
    else if (key === "." || key.startsWith("..")) problems.set(row.id, "dot");
    else if (!KEY.test(key)) problems.set(row.id, "invalid");
    else if (seen.has(key)) problems.set(row.id, "duplicate");
    seen.set(key, row.id);
  }
  return problems;
}

/** A key the apply changes. */
export interface KeyChange {
  change: "added" | "removed" | "changed" | "renamed";
  key: string;
  /** For a rename, the key it had. */
  from?: string;
  before?: ConfigValue;
  after?: ConfigValue;
}

/** The keys rows change against the values the editor opened with, in row order, removals last. */
export function diffRows(initial: ValueMap, rows: readonly ValueRow[]): KeyChange[] {
  const changes: KeyChange[] = [];
  const kept = new Set<string>();
  for (const row of rows) {
    const before = row.original === undefined ? undefined : initial.get(row.original);
    if (row.original !== undefined) kept.add(row.original);
    if (!before) changes.push({ change: "added", key: row.key, after: row.value });
    else if (row.original !== row.key) changes.push({ change: "renamed", key: row.key, from: row.original, before, after: row.value });
    else if (!sameValue(before, row.value)) changes.push({ change: "changed", key: row.key, before, after: row.value });
  }
  for (const [key, before] of initial) {
    if (!kept.has(key)) changes.push({ change: "removed", key, before });
  }
  return changes;
}
