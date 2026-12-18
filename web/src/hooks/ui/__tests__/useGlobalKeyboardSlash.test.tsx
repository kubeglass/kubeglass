// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * "/" with a dialog open is the dialog's or nobody's. The page's filter
 * waits, and the key is canceled, as everywhere else outside a field:
 * Firefox's own "/" (Quick Find) opened its find bar over the dialog.
 */
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useGlobalKeyboard } from "../useGlobalKeyboard";

const press = (target: EventTarget) => {
  const e = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
};

function dialog() {
  const d = document.createElement("div");
  d.setAttribute("role", "dialog");
  d.setAttribute("aria-modal", "true");
  d.innerHTML = '<p>Keyboard shortcuts</p><input aria-label="Search">';
  document.body.append(d);
  return d;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("useGlobalKeyboard's /", () => {
  it("is canceled with a dialog open, and doesn't go to the page's filter", () => {
    renderHook(() => useGlobalKeyboard());
    const focusFilter = vi.fn();
    window.addEventListener("kubeglass:focus-filter", focusFilter);
    const d = dialog();
    expect(press(d.querySelector("p")!).defaultPrevented).toBe(true);
    expect(press(document.body).defaultPrevented).toBe(true);
    expect(focusFilter).not.toHaveBeenCalled();
    window.removeEventListener("kubeglass:focus-filter", focusFilter);
  });

  it("is typed in a field in the dialog", () => {
    renderHook(() => useGlobalKeyboard());
    const d = dialog();
    expect(press(d.querySelector("input")!).defaultPrevented).toBe(false);
  });
});
