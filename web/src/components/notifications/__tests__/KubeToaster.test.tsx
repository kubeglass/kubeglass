// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The toasts as sonner draws them, with KubeToaster's options. */
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { kubeToast, KubeToaster } from "@/components/notifications/Toast";
import { ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";

beforeEach(() => {
  useAppStore.setState({ toastPosition: "bottom-right" });
});
afterEach(() => {
  act(() => kubeToast.dismiss());
});

describe("KubeToaster", () => {
  // White on the dark theme's cyan accent was 2.4:1; Copy is on almost every failed request's toast.
  it("draws action buttons in the color made for text on the accent", async () => {
    render(<KubeToaster />);
    act(() => kubeToast.action("Pod web-1 restarted", "View", () => {}));
    const view = await screen.findByRole("button", { name: "View" });
    expect(view.style.backgroundColor).toBe("var(--accent)");
    expect(view.style.color).toBe("var(--accent-contrast)");

    act(() => kubeToast.apiError("Scale failed", new ApiError(500, "Internal", { error: "x", message: "boom", requestId: "req-1" })));
    const copy = await screen.findByRole("button", { name: "Copy" });
    expect(copy.style.color).toBe("var(--accent-contrast)");
  });
});
