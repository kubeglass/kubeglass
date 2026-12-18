// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it } from "vitest";

import { isTypingTarget } from "@/lib/typing-target";

function mount(html: string, selector: string): Element {
  document.body.innerHTML = html;
  const el = document.querySelector(selector);
  if (!el) throw new Error(`no ${selector}`);
  return el;
}

describe("isTypingTarget", () => {
  afterEach(() => { document.body.innerHTML = ""; });

  it("matches text fields, selects and editable elements", () => {
    expect(isTypingTarget(mount("<input type='text'>", "input"))).toBe(true);
    expect(isTypingTarget(mount("<input type='search'>", "input"))).toBe(true);
    expect(isTypingTarget(mount("<textarea></textarea>", "textarea"))).toBe(true);
    expect(isTypingTarget(mount("<select><option>a</option></select>", "select"))).toBe(true);
    expect(isTypingTarget(mount("<div contenteditable='true'><span>x</span></div>", "span"))).toBe(true);
  });

  it("matches Monaco's edit context and the terminal", () => {
    expect(isTypingTarget(mount("<div class='monaco-editor'><div class='native-edit-context'></div></div>", ".native-edit-context"))).toBe(true);
    expect(isTypingTarget(mount("<div class='xterm'><div class='xterm-screen'></div></div>", ".xterm-screen"))).toBe(true);
  });

  it("leaves buttons, checkboxes and plain elements to shortcuts", () => {
    expect(isTypingTarget(mount("<input type='checkbox'>", "input"))).toBe(false);
    expect(isTypingTarget(mount("<button>x</button>", "button"))).toBe(false);
    expect(isTypingTarget(mount("<div><a href='#'>x</a></div>", "a"))).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
    expect(isTypingTarget(window)).toBe(false);
  });
});
