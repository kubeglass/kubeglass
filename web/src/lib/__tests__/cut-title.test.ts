// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** A list cell's cut-off text (a node's name in the Pods list) had no way to be read whole. */
import { beforeEach, describe, expect, it } from "vitest";

import { titleIfCut } from "../cut-title";

/** jsdom lays nothing out: a box's widths are what the test says. */
function sized(el: HTMLElement, scrollWidth: number, clientWidth: number) {
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth });
  Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth });
}

describe("a cut cell's title", () => {
  let list: HTMLElement;
  beforeEach(() => {
    document.body.innerHTML = `<div id="list"><span class="truncate" id="node">node-2.us-east-1b</span><span class="truncate" title="own" id="own">x</span><span data-full="a-b"><span class="truncate" id="half">a-</span></span></div><span class="truncate" id="outside">out</span>`;
    list = document.getElementById("list")!;
  });
  const el = (id: string) => document.getElementById(id)!;

  it("is the whole text while it is cut, and goes once it fits", () => {
    sized(el("node"), 140, 90);
    titleIfCut(el("node"), list);
    expect(el("node")).toHaveAttribute("title", "node-2.us-east-1b");
    sized(el("node"), 90, 140);
    titleIfCut(el("node"), list);
    expect(el("node")).not.toHaveAttribute("title");
  });

  it("is found from a child under the pointer", () => {
    el("node").innerHTML = "<b>node-2</b>.us-east-1b";
    sized(el("node"), 140, 90);
    titleIfCut(el("node").firstElementChild, list);
    expect(el("node")).toHaveAttribute("title", "node-2.us-east-1b");
  });

  it("leaves text that fits, one with its own title or whole-name copy, and text outside the list", () => {
    sized(el("node"), 90, 90);
    titleIfCut(el("node"), list);
    expect(el("node")).not.toHaveAttribute("title");
    sized(el("own"), 200, 10);
    titleIfCut(el("own"), list);
    expect(el("own")).toHaveAttribute("title", "own");
    sized(el("half"), 200, 10);
    titleIfCut(el("half"), list);
    expect(el("half")).not.toHaveAttribute("title");
    sized(el("outside"), 200, 10);
    titleIfCut(el("outside"), list);
    expect(el("outside")).not.toHaveAttribute("title");
  });
});
