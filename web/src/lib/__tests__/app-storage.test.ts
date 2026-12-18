// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it } from "vitest";

import { appStorage, clearDemoStorage, stopSaving } from "@/lib/app-storage";
import { setDemoMode } from "@/lib/demoMode";

describe("appStorage", () => {
  afterEach(() => setDemoMode(false));

  it("keeps the demo's keys apart from the user's", () => {
    appStorage.setItem("kg.list.pods", "mine");
    setDemoMode(true);
    expect(appStorage.getItem("kg.list.pods")).toBeNull();
    appStorage.setItem("kg.list.pods", "demo");
    expect(localStorage.getItem("kg.list.pods")).toBe("mine");
    expect(localStorage.getItem("kubeglass-demo:kg.list.pods")).toBe("demo");

    clearDemoStorage();
    expect(localStorage.getItem("kubeglass-demo:kg.list.pods")).toBeNull();
    setDemoMode(false);
    expect(appStorage.getItem("kg.list.pods")).toBe("mine");
  });

  // Last: it stops saving for the rest of the file.
  it("saves nothing once a reload is on its way", () => {
    appStorage.setItem("kubeglass-store", "restored");
    stopSaving();
    appStorage.setItem("kubeglass-store", "written during unload");
    appStorage.removeItem("kubeglass-store");
    expect(localStorage.getItem("kubeglass-store")).toBe("restored");
  });
});
