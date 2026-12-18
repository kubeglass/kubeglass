// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { buildRegistry } from "@/kinds/registry";
import { ariaKey, browserKeeps, BUILTIN_KEYS, builtinKey, dockKeyHint, keyConflicts, type KeyEnv, keyLabel, keyOf, keysOn, menuShortcut, platformKey, shortcutRows } from "@/lib/extension-keys";

const press = (code: string, key: string, mods: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean } = {}) =>
  ({ code, key, ctrlKey: !!mods.ctrl, altKey: !!mods.alt, shiftKey: !!mods.shift, metaKey: !!mods.meta });

describe("keyOf", () => {
  it("writes a key press as the server writes keys", () => {
    // Shift-1 types "!" on a US keyboard; the key is still 1.
    expect(keyOf(press("Digit1", "!", { shift: true }))).toBe("Shift-1");
    expect(keyOf(press("KeyL", "l", { ctrl: true }))).toBe("Ctrl-L");
    expect(keyOf(press("KeyK", "K", { ctrl: true, shift: true }))).toBe("Ctrl-Shift-K");
    // Option on a Mac types another letter; the key is still K.
    expect(keyOf(press("KeyK", "˚", { alt: true }))).toBe("Alt-K");
    expect(keyOf(press("KeyP", "p", { shift: true, meta: true }))).toBe("Shift-Meta-P");
    expect(keyOf(press("Slash", "?", { shift: true }))).toBe("Shift-/");
    expect(keyOf(press("Space", " "))).toBe("Space");
    expect(keyOf(press("F5", "F5"))).toBe("F5");
    expect(keyOf(press("ArrowUp", "ArrowUp", { alt: true }))).toBe("Alt-ArrowUp");
    expect(keyOf(press("", "g"))).toBe("G");
  });
  it("leaves modifiers alone and keys entries can't have", () => {
    expect(keyOf(press("ShiftLeft", "Shift", { shift: true }))).toBeUndefined();
    expect(keyOf(press("Tab", "Tab"))).toBeUndefined();
  });
  it("reads as people write keys: ⌘ only on a Mac", () => {
    expect(keyLabel("Shift-1", true)).toBe("⇧1");
    expect(keyLabel("Ctrl-Alt-Shift-Meta-K", true)).toBe("⌃⌥⇧⌘K");
    expect(keyLabel("Ctrl-L", false)).toBe("Ctrl+L");
    expect(keyLabel("Mod-Shift-D", true)).toBe("⇧⌘D");
    expect(keyLabel("Mod-Shift-D", false)).toBe("Ctrl+Shift+D");
    expect(keyLabel("Mod--", true)).toBe("⌘-");
    expect(keyLabel("N", false)).toBe("n");
    expect(keyLabel("Shift-G", false)).toBe("Shift+G");
    expect(keyLabel("Alt-ArrowLeft", true)).toBe("⌥←");
    expect(keyLabel("Escape", false)).toBe("Esc");
    expect(platformKey("Mod-Shift-P", true)).toBe("Shift-Meta-P");
    expect(ariaKey("Mod-Shift-F", false)).toBe("Control+Shift+F");
    expect(ariaKey("Mod-D", true)).toBe("Meta+D");
  });
  it("is written as the row menus write their keys, where they can", () => {
    expect(menuShortcut("T")).toBe("t");
    expect(menuShortcut("Shift-T")).toBe("T");
    expect(menuShortcut("Ctrl-L")).toBe("Ctrl+l");
    expect(menuShortcut("7")).toBe("7");
    expect(menuShortcut("Alt-K")).toBeUndefined();
    expect(menuShortcut("Shift-1")).toBeUndefined();
    expect(menuShortcut(undefined)).toBeUndefined();
  });
});

describe("built-in keys", () => {
  it("come first where they work", () => {
    expect(builtinKey("Ctrl-K", [])?.label()).toBe("Open command palette");
    expect(builtinKey("Shift-F", ["lists"])?.label()).toBe("Forward a port of a pod, a Service, or a workload's ready pod");
    // An object's page has its list's keys.
    expect(builtinKey("Shift-F", ["pages"])?.label()).toBe("Forward a port of this pod or Service, or of one of the workload's ready pods");
    expect(builtinKey("Escape", ["pages"])?.label()).toBe("Up to the list, its filter kept");
    // The logs view's keys, only where it is.
    expect(builtinKey("T", ["logs"])?.label()).toBe("Show times");
    expect(builtinKey("W", ["pages"])).toBeUndefined();
    expect(builtinKey("Backspace", ["pages"])).toBeDefined();
    expect(builtinKey("Meta-W", [])?.label()).toBe("The browser keeps this key for itself");
    expect(builtinKey("Shift-1", ["lists", "pages"])).toBeUndefined();
    expect(builtinKey("Shift-T", ["lists", "pages"])).toBeUndefined();
    // The dock's: Shift-L and Shift-E open the logs and the YAML there, from a list and from a page.
    expect(builtinKey("Shift-L", ["lists"])?.label()).toBe("Logs of the focused row in the dock");
    expect(builtinKey("Shift-E", ["lists"])?.label()).toBe("YAML of the focused row in the dock, to edit");
    expect(builtinKey("Shift-L", ["pages"])?.label()).toBe("Logs in the dock");
    expect(builtinKey("Shift-E", ["pages"])?.label()).toBe("YAML in the dock, to edit");
    // u rolls back a Deployment, on its page and its row only: an extensions-file U works elsewhere.
    expect(builtinKey("U", ["pages"])).toBeUndefined();
    expect(builtinKey("U", ["lists"])).toBeUndefined();
    // z on an object's Events tab, as on the Events list: an extensions-file Z there would be shadowed.
    expect(builtinKey("Z", ["pages"])?.label()).toBe("On the Events tab, only the Warning events");
  });
  it("are named when the file's keys meet them or each other", () => {
    const registry = buildRegistry(undefined);
    const conflicts = keyConflicts({
      actions: [
        { name: "Forward", kinds: ["Pod"], command: "x", key: "Shift-F" },
        { name: "Tail", kinds: ["Pod"], command: "x", key: "Shift-T" },
        { name: "Tail again", kinds: ["pods"], command: "y", key: "Shift-T" },
        { name: "On deployments", kinds: ["Deployment"], command: "y", key: "Ctrl-U" },
        { name: "On services", kinds: ["svc"], command: "y", key: "Ctrl-U" },
        // The kinds' own list actions: Set image on deployments, Force delete on pods.
        { name: "Image", kinds: ["deploy"], command: "x", key: "I" },
        { name: "Kill", kinds: ["Pod"], command: "x", key: "Shift-K" },
        { name: "Anything", kinds: ["*"], command: "x", key: "I" },
      ],
      hotkeys: { "Shift-1": { command: ":deploy" }, "Shift-/": { command: ":po" }, "Shift-T": { command: ":svc", description: "Services" } },
    }, (name) => {
      // The kinds' own list actions, as useKindRegistry adds them.
      const k = registry.resolve(name);
      const actions: Record<string, { key: string; label: () => string }[]> = { deployments: [{ key: "i", label: () => "Set image" }], pods: [{ key: "K", label: () => "Force delete" }] };
      const own = actions[k?.id ?? ""];
      return k && { id: k.id, actions: own };
    });
    expect(conflicts).toEqual([
      { key: "Shift-F", entry: "Forward", takenBy: "Forward a port of a pod, a Service, or a workload's ready pod" },
      { key: "Shift-T", entry: "Tail again", takenBy: "Tail" },
      { key: "I", entry: "Image", takenBy: "Set image" },
      { key: "Shift-K", entry: "Kill", takenBy: "Force delete" },
      { key: "I", entry: "Anything", takenBy: "Image" },
      { key: "Shift-/", entry: ":po", takenBy: "Show or hide this help" },
      { key: "Shift-T", entry: "Services", takenBy: "Tail" },
    ]);
  });
});

const MAC: KeyEnv = { mac: true, firefox: false };
const OTHER: KeyEnv = { mac: false, firefox: false };

describe("the keys browsers keep", () => {
  it("are Chromium's reserved commands on each platform, and Firefox's private window", () => {
    for (const k of ["Ctrl-T", "Ctrl-W", "Ctrl-Shift-T", "Ctrl-Shift-W", "Ctrl-Shift-N", "Ctrl-PageDown"]) expect(browserKeeps(k, OTHER), k).toBe(true);
    for (const k of ["Meta-T", "Meta-W", "Shift-Meta-T", "Shift-Meta-W", "Shift-Meta-]", "Shift-Meta-["]) expect(browserKeeps(k, MAC), k).toBe(true);
    // Ctrl+Shift+T is free on a Mac, ⌘T elsewhere is no key at all.
    expect(browserKeeps("Ctrl-Shift-T", MAC)).toBe(false);
    expect(browserKeeps("Mod-Shift-P", OTHER)).toBe(false);
    expect(browserKeeps("Mod-Shift-P", { mac: false, firefox: true })).toBe(true);
    expect(browserKeeps("Mod-Shift-P", { mac: true, firefox: true })).toBe(true);
  });

  it("are never one of KubeGlass's keys on the platform the browser keeps them on", () => {
    for (const env of [MAC, OTHER]) {
      for (const b of BUILTIN_KEYS) {
        if (b.place === "browser" || (b.only && (b.only === "mac") !== env.mac)) continue;
        for (const k of b.keys) expect(browserKeeps(k, env), `${b.label()}: ${k} (${env.mac ? "Mac" : "elsewhere"})`).toBe(false);
      }
    }
  });

  it("aren't listed in Firefox, which keeps ⌘⇧P and Ctrl+Shift+P", () => {
    const keys = (env: KeyEnv) => [...shortcutRows("general", env), ...shortcutRows("terminal", env)].flatMap((r) => r.keys);
    expect(keys(MAC)).toContain("⇧⌘P");
    expect(keys({ mac: true, firefox: true })).not.toContain("⇧⌘P");
    expect(keys({ mac: false, firefox: true })).not.toContain("Ctrl+Shift+P");
  });
});

describe("the shortcut list", () => {
  it("writes ⌘ only on a Mac", () => {
    for (const section of ["general", "lists", "pages", "logs", "clusters", "terminal"] as const) {
      for (const row of shortcutRows(section, OTHER)) {
        for (const k of row.keys) expect(k, row.label).not.toMatch(/[⌘⌃⇧⌥]/);
      }
    }
    const search = (env: KeyEnv) => shortcutRows("terminal", env).find((r) => r.label === "Search in terminal")?.keys;
    expect(search(MAC)).toEqual(["⌘F"]);
    expect(search(OTHER)).toEqual(["Ctrl+Shift+F", "Ctrl+F"]);
  });

  it("has the keys the dialog listed by hand: the Clusters page's o and the terminal's zoom out", () => {
    expect(shortcutRows("clusters", OTHER).find((r) => r.label === "Open or close the row")?.keys).toEqual(["o", "Space"]);
    expect(shortcutRows("terminal", MAC).find((r) => r.label === "Zoom out")?.keys).toEqual(["⌘-"]);
    const conflicts = keyConflicts({ hotkeys: { O: { command: ":po" }, "Meta--": { command: ":svc" } } });
    expect(conflicts).toEqual([
      { key: "O", entry: ":po", takenBy: "Open or close the row" },
      { key: "Meta--", entry: ":svc", takenBy: "Zoom out" },
    ]);
  });
});

describe("dockKeyHint", () => {
  it("names the dock's key for an action on this platform, or none", () => {
    expect(dockKeyHint("newTab", MAC)).toEqual({ label: "⌃⇧T", aria: "Control+Shift+T" });
    expect(dockKeyHint("newTab", OTHER)).toEqual({ label: "Ctrl+Shift+`", aria: "Control+Shift+`" });
    expect(dockKeyHint("closeTab", MAC)?.label).toBe("⌃⇧W");
    expect(dockKeyHint("closeTab", OTHER)).toBeUndefined();
    expect(dockKeyHint("fullscreen", MAC)?.label).toBe("⇧⌘F");
    expect(dockKeyHint("fullscreen", OTHER)).toBeUndefined();
    expect(dockKeyHint("search", OTHER)?.label).toBe("Ctrl+Shift+F");
    expect(dockKeyHint("splitV", OTHER)?.label).toBe("Ctrl+Shift+D");
    expect(dockKeyHint("clear", OTHER)).toBeUndefined();
    expect(dockKeyHint("quickCommands", { mac: true, firefox: true })).toBeUndefined();
  });

  it("reads keys that are on the platform the entry is for", () => {
    const toggle = BUILTIN_KEYS.filter((b) => b.action === "togglePanel");
    expect(toggle.flatMap((b) => keysOn(b, MAC))).toEqual(["Meta-`", "Ctrl-Shift-`"]);
    expect(toggle.flatMap((b) => keysOn(b, OTHER))).toEqual(["Ctrl-`"]);
  });
});
