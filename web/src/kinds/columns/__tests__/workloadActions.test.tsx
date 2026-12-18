// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ post: vi.fn(async () => ({})) }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
const dialog = vi.hoisted(() => ({ confirm: vi.fn(async (_opts: Record<string, unknown>) => false) }));
vi.mock("@/components/dialogs/ConfirmDialog", () => dialog);
const toast = vi.hoisted(() => ({ success: vi.fn(), apiError: vi.fn(), action: vi.fn() }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));

import { currentRegistry } from "@/kinds/registry";
import type { ActionContext, Row } from "@/kinds/types";
import { useAppStore } from "@/stores/appStore";

import { CRONJOB_ACTIONS } from "../workloadActions";

const cronjobs = currentRegistry().resolve("cronjobs")!;
const ctx = { kind: cronjobs, queryClient: new QueryClient(), dialog: vi.fn(), navigate: vi.fn() } as unknown as ActionContext;
const job = (name: string, cluster?: string, suspend = false): Row => ({ obj: { metadata: { name, namespace: "batch" }, spec: { suspend } }, cluster });
const action = (id: string) => CRONJOB_ACTIONS.find((a) => a.id === id)!;

describe("CronJob actions in a list", () => {
  it("ask before they run, suspend or resume, naming the rows and their clusters, and do nothing on no", async () => {
    const rows = [job("nightly", "shop-prod"), job("hourly", "shop-prod")];
    for (const id of ["trigger", "suspend", "resume"]) {
      dialog.confirm.mockClear();
      await action(id).run(rows, ctx);
      expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringContaining("batch/nightly, batch/hourly"), guard: expect.objectContaining({ clusters: ["shop-prod"] }) }));
    }
    expect(dialog.confirm.mock.calls[0]![0]).toMatchObject({ title: "Resume 2 CronJobs?" });
    expect(api.post).not.toHaveBeenCalled();
    dialog.confirm.mockResolvedValueOnce(true);
    await action("trigger").run([job("nightly", "shop-prod")], ctx);
    expect(api.post).toHaveBeenCalledWith("/api/v1/namespaces/batch/cronjobs/nightly/trigger", {}, { cluster: "shop-prod" });
  });

  it("say which Job a run started, and Open goes to it on the row's cluster", async () => {
    useAppStore.setState({ currentContext: "home" });
    for (const [cluster, href] of [
      ["shop-prod", "/resources/jobs/batch/nightly-manual-1?ctx=shop-prod"],
      [undefined, "/resources/jobs/batch/nightly-manual-1"],
    ] as const) {
      toast.action.mockClear();
      toast.success.mockClear();
      vi.mocked(ctx.navigate).mockClear();
      dialog.confirm.mockResolvedValueOnce(true);
      api.post.mockResolvedValueOnce({ data: { job: "nightly-manual-1" } });
      await action("trigger").run([job("nightly", cluster)], ctx);
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.action).toHaveBeenCalledWith("Started Job nightly-manual-1", "Open", expect.any(Function));
      (toast.action.mock.calls[0]![2] as () => void)();
      expect(ctx.navigate).toHaveBeenCalledWith(href);
    }

    // Open after a switch to another cluster still goes to the cluster the Job runs on.
    toast.action.mockClear();
    dialog.confirm.mockResolvedValueOnce(true);
    api.post.mockResolvedValueOnce({ data: { job: "nightly-manual-2" } });
    await action("trigger").run([job("nightly")], ctx);
    useAppStore.setState({ currentContext: "elsewhere" });
    (toast.action.mock.calls[0]![2] as () => void)();
    expect(ctx.navigate).toHaveBeenLastCalledWith("/resources/jobs/batch/nightly-manual-2?ctx=home");
  });
});
