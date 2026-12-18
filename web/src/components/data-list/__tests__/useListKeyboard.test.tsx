// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { useListKeyboard } from "../useListKeyboard";

const rows = ["a", "b", "c"];

function List() {
  const [focused, setFocused] = useState<string | undefined>("a");
  useListKeyboard({ rows, rowKey: (r) => r, focusedKey: focused, setFocusedKey: setFocused, clear: () => setFocused(undefined) });
  return <p data-testid="focused">{focused ?? "none"}</p>;
}

const focused = () => document.querySelector("[data-testid=focused]")?.textContent;

afterEach(() => {
  document.body.innerHTML = "";
});

describe("useListKeyboard", () => {
  it("leaves keys in the dock, in a view with its own keys, and keys a control took", () => {
    const { container } = render(
      <>
        <List />
        <div className="terminal-panel-frame"><div role="tab" tabIndex={0}>a dock tab</div></div>
        <div data-own-keys=""><div tabIndex={-1}>the logs</div></div>
        <div role="slider" tabIndex={0} aria-valuenow={0} onKeyDown={(e) => e.preventDefault()}>a chart</div>
      </>,
    );
    const at = (text: string) => [...container.querySelectorAll("div")].find((d) => d.textContent === text)!;
    fireEvent.keyDown(at("a dock tab"), { key: "j" });
    fireEvent.keyDown(at("the logs"), { key: "j" });
    fireEvent.keyDown(at("a chart"), { key: "ArrowDown" });
    fireEvent.keyDown(at("a dock tab"), { key: "Escape" });
    expect(focused()).toBe("a");
    fireEvent.keyDown(document.body, { key: "j" });
    expect(focused()).toBe("b");
  });

  it("keeps its keys while a dialog left mounted in the hidden dock is out of sight", () => {
    render(
      <>
        <List />
        <div style={{ display: "none" }}><div role="dialog" aria-modal="true">a picker</div></div>
      </>,
    );
    fireEvent.keyDown(document.body, { key: "j" });
    expect(focused()).toBe("b");
  });

  it("leaves its keys to an open dialog", () => {
    render(
      <>
        <List />
        <div role="dialog" aria-modal="true">a dialog</div>
      </>,
    );
    fireEvent.keyDown(document.body, { key: "j" });
    expect(focused()).toBe("a");
  });
});
