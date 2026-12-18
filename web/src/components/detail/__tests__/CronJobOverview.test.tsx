// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { I18nProvider } from "@/i18n";
import type { CronJob } from "@/types/kubernetes";

import { CronJobOverview } from "../CronJobOverview";

const cronJob = (suspend: boolean) => ({
  apiVersion: "batch/v1", kind: "CronJob",
  metadata: { name: "report", namespace: "shop" },
  spec: { schedule: "*/5 * * * *", suspend, jobTemplate: {} },
  status: { lastScheduleTime: new Date(Date.now() - 5 * 60_000).toISOString() },
}) as unknown as CronJob;

// The card said "Suspend: false" and "5m ago" and "Never" in every language.
describe("CronJobOverview", () => {
  it("says whether it is suspended, and its times, in words", () => {
    render(<I18nProvider locale="en"><CronJobOverview data={cronJob(true)} /></I18nProvider>);
    expect(screen.getByText("Suspended").nextElementSibling?.textContent).toBe("Yes");
    expect(screen.getByText("5m ago")).toBeInTheDocument();
    expect(screen.getByText("Last successful").nextElementSibling?.textContent).toBe("Never");
    expect(screen.queryByText("true")).toBeNull();
  });

  it("says it in the user's language", async () => {
    render(<I18nProvider locale="de"><CronJobOverview data={cronJob(false)} /></I18nProvider>);
    await waitFor(() => expect(screen.getByText("vor 5m")).toBeInTheDocument());
    expect(screen.getByText("Nein")).toBeInTheDocument();
    expect(screen.queryByText("false")).toBeNull();
    expect(screen.queryByText(/ ago$/)).toBeNull();
  });
});
