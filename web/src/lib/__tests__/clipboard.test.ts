// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Over plain HTTP at a name other than localhost the page isn't a secure
 * context, and browsers leave navigator.clipboard out: copy actions did
 * nothing, said nothing, or threw. They copy through a hidden textarea and
 * document.execCommand("copy") there, and say when that fails too.
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));

import { copyText } from "@/components/resource-list/copyText";
import { useCopyToClipboard } from "@/hooks/ui/useCopyToClipboard";

const exec = vi.fn<(command: string) => boolean>();
let copied = "";

beforeEach(() => {
  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  exec.mockImplementation((command) => {
    const field = document.activeElement as HTMLTextAreaElement | null;
    copied = command === "copy" && field?.tagName === "TEXTAREA" ? field.value.slice(field.selectionStart, field.selectionEnd) : "";
    return command === "copy";
  });
  Object.defineProperty(document, "execCommand", { value: exec, configurable: true });
  copied = "";
  toast.success.mockReset();
  toast.error.mockReset();
});

afterEach(() => {
  delete (navigator as { clipboard?: unknown }).clipboard;
  delete (document as { execCommand?: unknown }).execCommand;
});

describe("copying without navigator.clipboard", () => {
  it("copies a name from a list and says so", async () => {
    copyText("web-1");
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(copied).toBe("web-1");
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("copies with the hook, which reports it", async () => {
    const { result } = renderHook(() => useCopyToClipboard());
    let ok = false;
    await act(async () => { ok = await result.current.copy("kubectl get pods"); });
    expect(ok).toBe(true);
    expect(copied).toBe("kubectl get pods");
  });

  it("says it couldn't copy when the browser refuses that too", async () => {
    exec.mockReturnValue(false);
    copyText("web-1");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
  });
});
