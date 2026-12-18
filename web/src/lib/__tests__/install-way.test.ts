// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { installWay } from "../utils";

const SAFARI_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const CHROME_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const EDGE_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0";
const FIREFOX_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:144.0) Gecko/20100101 Firefox/144.0";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";
const FIREFOX_IOS = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/144.0 Mobile/15E148 Safari/605.1.15";
const ANDROID_CHROME = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36";
const ANDROID_FIREFOX = "Mozilla/5.0 (Android 15; Mobile; rv:144.0) Gecko/144.0 Firefox/144.0";

describe("installWay", () => {
  it("is the Dock for Safari on a Mac, and the Home Screen on an iPhone or an iPad, whose Safari says Macintosh", () => {
    expect(installWay(SAFARI_MAC, 0)).toBe("dock");
    expect(installWay(IPHONE, 5)).toBe("homeScreen");
    expect(installWay(FIREFOX_IOS, 5)).toBe("homeScreen");
    // iPadOS Safari asks for the desktop site: a Mac's user agent, with touch.
    expect(installWay(SAFARI_MAC, 5)).toBe("homeScreen");
  });

  it("is the browser's own install for Chrome and Edge, and the menu on Android", () => {
    expect(installWay(CHROME_MAC, 0)).toBe("browser");
    expect(installWay(EDGE_WIN, 0)).toBe("browser");
    expect(installWay(ANDROID_CHROME, 5)).toBe("android");
    expect(installWay(ANDROID_FIREFOX, 5)).toBe("android");
  });

  it("says Firefox on a computer can't", () => {
    expect(installWay(FIREFOX_MAC, 0)).toBe("firefox");
  });
});
