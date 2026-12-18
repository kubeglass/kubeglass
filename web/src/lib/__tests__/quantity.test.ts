// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { formatAmount, formatCores, formatMemory, formatMemoryUsage, formatSpecMemory, quantityValue } from "@/lib/quantity";
import { formatUsage } from "@/lib/usage-chart";

const MI = 2 ** 20;

describe("quantityValue", () => {
  it("reads cores, millicores and the smaller units", () => {
    expect(quantityValue("250m")).toBe(0.25);
    expect(quantityValue("1900m")).toBe(1.9);
    expect(quantityValue("100m")).toBe(0.1);
    expect(quantityValue("1.5")).toBe(1.5);
    expect(quantityValue("500u")).toBeCloseTo(0.0005);
    expect(quantityValue("100n")).toBeCloseTo(1e-7);
    expect(quantityValue(2)).toBe(2);
  });

  it("reads binary and decimal suffixes, signs and exponents", () => {
    expect(quantityValue("32803840Ki")).toBe(32803840 * 1024);
    expect(quantityValue("2Gi")).toBe(2 * 2 ** 30);
    expect(quantityValue("1.5G")).toBe(1.5e9);
    expect(quantityValue("1e3")).toBe(1000);
    expect(quantityValue("-1")).toBe(-1);
    expect(quantityValue(" 64Mi ")).toBe(64 * 2 ** 20);
  });

  it("returns undefined for what isn't a quantity", () => {
    for (const q of ["lots", "", "1Gb", undefined, null, {}]) expect(quantityValue(q), JSON.stringify(q)).toBeUndefined();
  });
});

describe("formatCores", () => {
  it("writes millicores below a core and cores from one up, never a bare number", () => {
    expect(formatCores(0.424)).toBe("424m");
    expect(formatCores(1.34)).toBe("1.34 cores");
    expect(formatCores(4)).toBe("4 cores");
    expect(formatCores(1)).toBe("1 core");
    expect(formatCores(1.5)).toBe("1.5 cores");
    expect(formatCores(0)).toBe("0m");
  });

  // The pod list read 0m where the chart read 0.4m and Rightsizing <1m.
  it("keeps a tenth of a millicore under 10m, as the usage chart does", () => {
    expect(formatCores(0.0004)).toBe("0.4m");
    expect(formatCores(0.0015)).toBe("1.5m");
    expect(formatCores(0.012)).toBe("12m");
    for (const v of [0.0004, 0.0015, 0.25, 1.5]) expect(formatCores(v)).toBe(formatUsage("cpu", v));
  });
});

describe("formatMemory", () => {
  it("writes Ki and Mi whole and Gi to one decimal, as Kubernetes does", () => {
    expect(formatMemory(64 * 2 ** 20)).toBe("64Mi");
    expect(formatMemory(1.5 * 2 ** 30)).toBe("1.5Gi");
    expect(formatMemory(16 * 2 ** 30)).toBe("16Gi");
    expect(formatMemory(32803840 * 1024)).toBe("31.3Gi");
    expect(formatMemory(3 * 1024)).toBe("3Ki");
    expect(formatMemory(512)).toBe("512B");
    expect(formatMemory(0)).toBe("0");
  });
});

describe("formatSpecMemory", () => {
  // 2000Mi read 2Gi, which is itself a quantity: 2048Mi.
  it("writes a spec's amount in the largest unit from Mi up that holds it exactly, as kubectl does", () => {
    expect(formatSpecMemory(2000 * MI)).toBe("2000Mi");
    expect(formatSpecMemory(8 * 1024 * MI)).toBe("8Gi");
    expect(formatSpecMemory(2 * 1024 * 1024 * MI)).toBe("2Ti");
    expect(formatSpecMemory(1536 * MI)).toBe("1536Mi");
    // Not a whole Mi (Ki or decimal units): rounded as formatMemory rounds.
    expect(formatSpecMemory(16247984 * 1024)).toBe("15.5Gi");
    expect(formatSpecMemory(1e9)).toBe("954Mi");
    expect(formatAmount("bytes", "2000Mi")).toBe("2000Mi");
    expect(formatAmount("bytes", "8Gi")).toBe("8Gi");
  });

  // 1G read 954Mi and 1536Ki 2Mi: other amounts. kubectl describe quota prints them as written.
  it("writes a quantity as written when the rounded text would be another amount", () => {
    for (const q of ["1G", "500M", "1536Ki", "100000Ki"]) expect(formatAmount("bytes", q)).toBe(q);
    expect(formatAmount("bytes", "1.5Gi")).toBe("1536Mi");
    expect(formatAmount("bytes", "512Ki")).toBe("512Ki");
    expect(formatAmount("bytes", "1664Mi")).toBe("1664Mi");
    expect(formatAmount("bytes", "2147483648")).toBe("2Gi");
  });
});

describe("formatMemoryUsage", () => {
  // kubectl top prints whole Mi: 1065Mi read 1Gi.
  it("writes memory in use in whole Mi, as kubectl top prints it", () => {
    expect(formatMemoryUsage(1065 * MI)).toBe("1065Mi");
    expect(formatMemoryUsage(30 * 1024 * MI)).toBe("30720Mi");
    expect(formatMemoryUsage(512 * 1024)).toBe("512Ki");
    expect(formatUsage("memory", 1065 * MI)).toBe("1065Mi");
  });
});

describe("formatAmount", () => {
  it("writes a quantity in its unit, and what doesn't parse as written", () => {
    expect(formatAmount("cores", "1")).toBe("1 core");
    expect(formatAmount("cores", "1300m")).toBe("1.3 cores");
    expect(formatAmount("cores", "250m")).toBe("250m");
    expect(formatAmount("bytes", "1664Mi")).toBe("1664Mi");
    expect(formatAmount("count", "13")).toBe("13");
    expect(formatAmount("count", "lots")).toBe("lots");
  });
});
