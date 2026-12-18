// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import {
  base64ToBytes,
  bytesToBase64,
  decodeValue,
  diffRows,
  encodeRows,
  keyProblems,
  lastAppliedWithRows,
  rowsOf,
  type ValueRow,
  valuesOf,
  withRows,
} from "../config-values";

const b64 = (s: string) => bytesToBase64(new TextEncoder().encode(s));
const bytes = (...b: number[]) => new Uint8Array(b);

describe("decoding values", () => {
  it("round-trips base64, long values included", () => {
    const long = new Uint8Array(100_000).map((_, i) => i % 256);
    expect(base64ToBytes(bytesToBase64(long))).toEqual(long);
    expect(bytesToBase64(new TextEncoder().encode("héllo ✓"))).toBe("aMOpbGxvIOKckw==");
  });

  it("shows UTF-8 as text and anything else as bytes", () => {
    expect(decodeValue(new TextEncoder().encode("pässwörd ✓ 🔑"))).toEqual({ kind: "text", text: "pässwörd ✓ 🔑" });
    expect(decodeValue(bytes(0xff, 0xfe, 0x00))).toMatchObject({ kind: "binary" });
    expect(decodeValue(bytes(0x61, 0x00, 0x62))).toMatchObject({ kind: "binary" }); // NUL
    expect(decodeValue(new TextEncoder().encode("a\rb"))).toMatchObject({ kind: "binary" }); // a lone CR
    expect(decodeValue(new TextEncoder().encode("a\r\nb\nc"))).toMatchObject({ kind: "binary" }); // mixed line ends
    expect(decodeValue(new TextEncoder().encode("a\r\nb\r\n"))).toEqual({ kind: "text", text: "a\nb\n", crlf: true });
  });

  it("writes a Secret back as it was, whatever its values are", () => {
    const data = {
      text: b64("plain"),
      utf8: b64("grüße ✓\n"),
      crlf: b64("line one\r\nline two\r\n"),
      bom: b64("\uFEFFwith a byte order mark"),
      empty: "",
      keystore: bytesToBase64(bytes(0xfe, 0xed, 0xfe, 0xed, 0x00, 0x02, 0xff)),
    };
    const rows = rowsOf(valuesOf("secret", { data }));
    expect(rows.find((r) => r.key === "keystore")!.value.kind).toBe("binary");
    expect(rows.find((r) => r.key === "bom")!.value).toEqual({ kind: "text", text: "\uFEFFwith a byte order mark" });
    expect(encodeRows("secret", rows)).toEqual({ data });
  });

  it("keeps a ConfigMap's text in data and its bytes in binaryData", () => {
    const obj = {
      data: { "app.conf": "listen 8080\n", odd: "a\rb", nul: "x\u0000y" },
      binaryData: { "logo.png": bytesToBase64(bytes(0x89, 0x50, 0x4e, 0x47)), "looks-like-text": b64("hello") },
    };
    const rows = rowsOf(valuesOf("configmap", obj));
    expect(rows.find((r) => r.key === "odd")!.value.kind).toBe("binary");
    expect(rows.find((r) => r.key === "looks-like-text")!.value.kind).toBe("binary");
    expect(encodeRows("configmap", rows)).toEqual(obj);
  });
});

describe("editing keys", () => {
  const initial = valuesOf("secret", { data: { user: b64("admin"), password: b64("hunter2"), token: b64("abc"), old: b64("same") } });
  const edit = (f: (rows: ValueRow[]) => ValueRow[]) => f(rowsOf(initial));

  it("says which keys are added, removed, renamed and changed", () => {
    const rows = edit((rows) => [
      ...rows
        .filter((r) => r.key !== "token")
        .map((r) => (r.key === "password" ? { ...r, value: { kind: "text" as const, text: "correct horse" } } : r))
        .map((r) => (r.key === "old" ? { ...r, key: "renamed" } : r)),
      { id: 99, key: "api-key", value: { kind: "text", text: "k-123" } },
    ]);
    expect(diffRows(initial, rows)).toEqual([
      { change: "changed", key: "password", before: { kind: "text", text: "hunter2" }, after: { kind: "text", text: "correct horse" } },
      { change: "renamed", key: "renamed", from: "old", before: { kind: "text", text: "same" }, after: { kind: "text", text: "same" } },
      { change: "added", key: "api-key", after: { kind: "text", text: "k-123" } },
      { change: "removed", key: "token", before: { kind: "text", text: "abc" } },
    ]);
    expect(encodeRows("secret", rows)).toEqual({
      data: { user: b64("admin"), password: b64("correct horse"), renamed: b64("same"), "api-key": b64("k-123") },
    });
  });

  it("finds nothing to change when nothing changed", () => {
    expect(diffRows(initial, rowsOf(initial))).toEqual([]);
  });

  it("checks keys as Kubernetes does", () => {
    const rows: ValueRow[] = [
      { id: 1, key: "", value: { kind: "text", text: "" } },
      { id: 2, key: "has space", value: { kind: "text", text: "" } },
      { id: 3, key: ".", value: { kind: "text", text: "" } },
      { id: 4, key: "..data", value: { kind: "text", text: "" } },
      { id: 5, key: "k".repeat(254), value: { kind: "text", text: "" } },
      { id: 6, key: "tls.crt", value: { kind: "text", text: "" } },
      { id: 7, key: "tls.crt", value: { kind: "text", text: "" } },
      { id: 8, key: ".hidden_ok-1", value: { kind: "text", text: "" } },
    ];
    expect(Object.fromEntries(keyProblems(rows))).toEqual({ 1: "empty", 2: "invalid", 3: "dot", 4: "dot", 5: "long", 7: "duplicate" });
  });

  it("builds the object to apply with data only, never stringData", () => {
    const obj = { apiVersion: "v1", kind: "Secret", metadata: { name: "db", namespace: "shop", resourceVersion: "42" }, type: "Opaque", data: { a: b64("1") }, stringData: { b: "2" } };
    const next = withRows("secret", obj, [{ id: 1, key: "a", value: { kind: "text", text: "one" } }]);
    expect(next).toEqual({ apiVersion: "v1", kind: "Secret", metadata: obj.metadata, type: "Opaque", data: { a: b64("one") } });
    expect(withRows("secret", obj, [])).not.toHaveProperty("data");
  });
});

describe("lastAppliedWithRows", () => {
  const initial = valuesOf("secret", { data: { user: b64("admin"), pass: b64("hunter2"), token: b64("t0"), extra: b64("e") } });
  const rowsWith = (edit: (r: ReturnType<typeof rowsOf>[number]) => ReturnType<typeof rowsOf>[number] | null) =>
    rowsOf(initial).flatMap((r) => { const e = edit(r); return e ? [e] : []; });

  it("puts the new values where kubectl had them, renamed, and drops the removed ones", () => {
    const applied = JSON.stringify({ kind: "Secret", data: { user: b64("admin"), pass: b64("hunter2"), token: b64("t0") } });
    const rows = rowsWith((r) => {
      if (r.key === "pass") return { ...r, value: { kind: "text", text: "s3cret" } };
      if (r.key === "user") return { ...r, key: "username" };
      if (r.key === "token") return null;
      return r;
    });
    const next = JSON.parse(lastAppliedWithRows(applied, initial, rows)!) as { data: Record<string, string> };
    // "extra" was added with kubectl edit: kubectl apply doesn't own it, so it isn't added.
    expect(next.data).toEqual({ username: b64("admin"), pass: b64("s3cret") });
  });

  it("keeps text in stringData as text, and moves bytes to data", () => {
    const applied = JSON.stringify({ kind: "Secret", stringData: { pass: "hunter2", user: "admin" } });
    const rows = rowsWith((r) => {
      if (r.key === "pass") return { ...r, value: { kind: "text", text: "s3cret" } };
      if (r.key === "user") return { ...r, value: { kind: "binary", bytes: new Uint8Array([0xff]) } };
      return r;
    });
    const next = JSON.parse(lastAppliedWithRows(applied, initial, rows)!) as { data: Record<string, string>; stringData: Record<string, string> };
    expect(next.stringData).toEqual({ pass: "s3cret" });
    expect(next.data).toEqual({ user: bytesToBase64(new Uint8Array([0xff])) });
  });

  it("leaves an annotation alone that doesn't change, isn't JSON or was shown redacted", () => {
    const applied = JSON.stringify({ kind: "Secret", data: { user: b64("admin") } });
    expect(lastAppliedWithRows(applied, initial, rowsOf(initial))).toBeUndefined();
    expect(lastAppliedWithRows("not json", initial, [])).toBeUndefined();
    expect(lastAppliedWithRows(JSON.stringify({ data: { pass: "REDACTED" } }), initial, [])).toBeUndefined();
  });
});
