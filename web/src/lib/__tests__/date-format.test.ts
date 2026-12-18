// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { currentLocale, I18nProvider } from "@/i18n";
import { formatDate, formatDateTime, formatTime } from "@/lib/date-format";
import { useAppStore } from "@/stores/appStore";

// 13:21:05 local time on October 11, 2026, and midnight after it.
const afternoon = new Date(2026, 9, 11, 13, 21, 5);
const midnight = new Date(2026, 9, 12, 0, 5, 0);

const inLocale = async (locale: string) => {
  render(createElement(I18nProvider, { locale, children: createElement("span") }));
  // Loading a language's messages can take a while on a busy machine.
  await waitFor(() => expect(currentLocale()).toBe(locale), { timeout: 15_000 });
};

describe("date formatting", () => {
  afterEach(async () => {
    useAppStore.setState({ timeFormat: "24h" });
    await inLocale("en");
  }, 20_000);

  it("follows the time-format setting", () => {
    useAppStore.setState({ timeFormat: "24h" });
    expect(formatDateTime(afternoon)).toMatch(/13:21$/);
    expect(formatTime(midnight)).toBe("00:05");
    useAppStore.setState({ timeFormat: "12h" });
    expect(formatDateTime(afternoon)).toMatch(/1:21\sPM$/);
    expect(formatTime(afternoon, { seconds: true })).toMatch(/^1:21:05\sPM$/);
    // A caller may ask for a clock of its own.
    expect(formatTime(afternoon, { hour12: false })).toBe("13:21");
  });

  it("follows the app's language, not the browser's", { timeout: 20_000 }, async () => {
    await inLocale("de");
    expect(formatDateTime(afternoon)).toBe("11. Okt. 2026, 13:21");
    expect(formatDate(afternoon)).toBe("11. Okt. 2026");
  });

  it("leaves out this year's year when short, and says nothing for no date", () => {
    expect(formatDate(afternoon, { short: true, now: afternoon.getTime() })).toBe("Oct 11");
    expect(formatDate(afternoon, { short: true, now: new Date(2027, 0, 2).getTime() })).toBe("Oct 11, 2026");
    expect(formatDateTime("not a date")).toBe("");
    expect(formatDate("")).toBe("");
  });
});
