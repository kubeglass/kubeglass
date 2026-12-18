// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The command blocks took the cursor's row in the window from before a
 * chunk was written, so a mark after a few lines of output in the same
 * chunk, or anywhere once the scrollback grew, put the gutter's marker and
 * an exported block's lines in the wrong place.
 */
import { describe, expect, it } from "vitest";

import { attachShellIntegration, ShellIntegrationManager } from "../ShellIntegrationManager";
import { FakeScreen } from "./fake-screen";

const OSC = (mark: string) => `\x1b]133;${mark}\x07`;

describe("shell integration", () => {
  it("places each mark at the buffer line the parser meets it on, within a chunk too", () => {
    const screen = new FakeScreen();
    const manager = new ShellIntegrationManager();
    attachShellIntegration(screen as never, manager);
    screen.write(`old output\r\nmore\r\n${OSC("A")}$ ${OSC("B")}`);
    screen.write(`ls\r\n${OSC("C")}a.txt\r\nb.txt\r\n${OSC("D;2")}`);
    expect(manager.getBlocks()).toEqual([expect.objectContaining({ promptStart: 2, commandStart: 2, outputStart: 3, commandEnd: 5, exitCode: 2 })]);
  });

  it("leaves the marks out of a recording's text", () => {
    expect(ShellIntegrationManager.strip(`a${OSC("A")}$ ${OSC("D;0")}b\x1b]133;C\x1b\\`)).toBe("a$ b");
  });
});
