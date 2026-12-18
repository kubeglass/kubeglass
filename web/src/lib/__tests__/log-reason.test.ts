// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { lineSeverity, reasonLine } from "../log-reason";

describe("reasonLine", () => {
  it("takes the FATAL line over the shutdown that follows it", () => {
    expect(reasonLine([
      "listening on :8080",
      "FATAL could not load config: SMTP_HOST is not set",
      "closing database pool",
      "flushing 12 pending metrics",
      "shutdown complete, exit code 1",
    ])).toBe(1);
  });

  it("takes the first error over npm's ERR! trailer", () => {
    expect(reasonLine([
      "> app@1.0.0 start",
      "Error: connect ECONNREFUSED 10.0.0.5:5432",
      "    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1555:16)",
      "npm ERR! code ELIFECYCLE",
      "npm ERR! errno 1",
    ])).toBe(1);
  });

  it("takes a panic over its stack, whose paths say error and err", () => {
    expect(reasonLine([
      "starting worker",
      "panic: runtime error: index out of range [3] with length 3",
      "goroutine 1 [running]:",
      "main.handle(...)",
      "\t/app/internal/error/handler.go:42 +0x1d",
      "\t/go/pkg/mod/github.com/pkg/errors@v0.9.1/err.go:12",
    ])).toBe(1);
  });

  it("ranks a fatal line above an earlier error, and an error above words that something failed", () => {
    expect(reasonLine(["ERROR retry 1", "level=fatal msg=\"giving up\"", "ERROR retry 2"])).toBe(1);
    expect(reasonLine(["connection refused", "{\"level\":\"error\",\"msg\":\"db down\"}"])).toBe(1);
  });

  it("falls back to the last line", () => {
    expect(reasonLine(["starting", "listening on :8080"])).toBe(1);
  });
});

describe("lineSeverity", () => {
  it("reads levels as programs write them", () => {
    expect(lineSeverity("2026-10-05T22:11:50Z FATAL smtp: no such host")).toBe(3);
    expect(lineSeverity("fatal error: all goroutines are asleep - deadlock!")).toBe(3);
    expect(lineSeverity("F1011 10:00:00.000000       1 main.go:12] boom")).toBe(3);
    expect(lineSeverity("[ERROR] could not bind")).toBe(2);
    expect(lineSeverity("E1011 10:00:00.000000       1 reflector.go:138] watch failed")).toBe(2);
    expect(lineSeverity("Traceback (most recent call last):")).toBe(2);
    expect(lineSeverity("java.lang.IllegalStateException: closed")).toBe(2);
  });

  it("doesn't take a path, a file's name or a warning for an error", () => {
    expect(lineSeverity("\tat /srv/app/error/handler.js:12:3")).toBe(0);
    expect(lineSeverity("loading config from /etc/app/ERROR.d")).toBe(0);
    expect(lineSeverity("WARN smtp: attempt 1 of 3 failed, retrying in 2s")).toBe(0);
    expect(lineSeverity("level=info msg=\"request failed, retrying\"")).toBe(0);
    expect(lineSeverity("dial tcp: lookup db: no such host")).toBe(1);
  });
});
