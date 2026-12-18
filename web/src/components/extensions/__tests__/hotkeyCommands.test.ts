// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { colonCommands } from "@/components/command-palette/colon";
import { hotkeyCommand, hotkeyNamespace, hotkeyRoute } from "@/components/extensions/hotkeyCommands";
import { buildRegistry } from "@/kinds/registry";

const registry = buildRegistry(undefined);
const commands = colonCommands({ kinds: registry.kinds, resolve: (n) => registry.resolve(n), aliases: { dp: "deployments" } });

describe("hotkeys take the palette's : commands", () => {
  it("go to a kind's list, in a namespace when given", () => {
    expect(hotkeyRoute(":deploy", commands)).toBe("/resources/deployments");
    expect(hotkeyRoute("po kube-system", commands)).toBe("/resources/pods?ns=kube-system");
    expect(hotkeyRoute(":dp all", commands)).toBe("/resources/deployments?ns=all");
    // Nodes have no namespace.
    expect(hotkeyRoute(":no x", commands)).toBe("/resources/nodes");
  });
  it("go to the palette's other pages", () => {
    expect(hotkeyRoute(":helm", commands)).toBe("/apps?tab=helm");
    expect(hotkeyRoute(":events shop", commands)).toBe("/timeline?show=events&ns=shop");
  });
  it("switch namespace with :ns NAME, as the palette does, and open the Namespaces list with :ns alone", () => {
    expect(hotkeyRoute(":ns shop", commands)).toBeUndefined();
    expect(hotkeyNamespace(":ns shop")).toBe("shop");
    expect(hotkeyNamespace("namespace all")).toBe("all");
    expect(hotkeyNamespace(":ns")).toBeUndefined();
    expect(hotkeyRoute(":ns", commands)).toBe("/resources/namespaces");
    expect(hotkeyNamespace(":po shop")).toBeUndefined();
  });
  it("leave to the palette what it runs itself, or doesn't have", () => {
    expect(hotkeyRoute(":ctx prod", commands)).toBeUndefined();
    expect(hotkeyCommand(":xray deploy", commands)?.command.cmd).toBe("xray");
    expect(hotkeyRoute(":xray deploy", commands)).toBeUndefined();
    expect(hotkeyCommand(":nothing", commands)).toBeUndefined();
  });
});
