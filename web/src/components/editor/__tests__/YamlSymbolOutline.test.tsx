// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

const platform = vi.hoisted(() => ({ mac: false }));
vi.mock("@/lib/utils", async (orig) => ({
  ...(await orig<object>()),
  get isMac() { return platform.mac; },
}));

import { YamlSymbolOutline } from "../YamlSymbolOutline";

const YAML = "apiVersion: v1\nkind: Pod\nmetadata:\n  name: web\n";

afterEach(() => { platform.mac = false; });

describe("YamlSymbolOutline", () => {
  it("names its filter key as this computer has it, and the key focuses the filter", () => {
    render(<YamlSymbolOutline yaml={YAML} />);
    const filter = screen.getByPlaceholderText("Filter symbols (Ctrl+Shift+O)");
    expect(filter).toHaveAttribute("aria-keyshortcuts", "Control+Shift+O");
    // With Shift held the browser reports the letter in upper case.
    fireEvent.keyDown(window, { key: "O", code: "KeyO", ctrlKey: true, shiftKey: true });
    expect(filter).toHaveFocus();
  });

  it("is ⌘⇧O on a Mac", () => {
    platform.mac = true;
    render(<YamlSymbolOutline yaml={YAML} />);
    const filter = screen.getByPlaceholderText("Filter symbols (⇧⌘O)");
    fireEvent.keyDown(window, { key: "o", code: "KeyO", metaKey: true, shiftKey: true });
    expect(filter).toHaveFocus();
  });
});

// role=tree held its header buttons and filter (axe aria-required-children), every entry was its own Tab stop,
// and a click on a leaf did nothing on the object's page.
describe("YamlSymbolOutline as a tree", () => {
  const DOC = "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n  labels:\n    app: web\nspec:\n  replicas: 2\n";

  it("has only tree items in its tree, and no axe violations", async () => {
    const { container } = render(<YamlSymbolOutline yaml={DOC} />);
    const tree = screen.getByRole("tree", { name: "YAML document outline" });
    expect(tree.querySelectorAll("button, input")).toHaveLength(0);
    expect([...tree.children].every((el) => el.getAttribute("role") === "treeitem")).toBe(true);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("is one Tab stop that the arrows move through, opening and closing entries", () => {
    render(<YamlSymbolOutline yaml={DOC} />);
    const items = () => screen.getAllByRole("treeitem");
    expect(items().filter((i) => i.tabIndex === 0)).toHaveLength(1);
    items()[0]!.focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toHaveAccessibleName("kind");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    const metadata = document.activeElement!;
    expect(metadata).toHaveAccessibleName("metadata");
    expect(metadata).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(metadata, { key: "ArrowLeft" });
    expect(metadata).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("treeitem", { name: "name" })).toBeNull();
    fireEvent.keyDown(metadata, { key: "ArrowRight" });
    fireEvent.keyDown(metadata, { key: "ArrowRight" });
    expect(document.activeElement).toHaveAccessibleName("name");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(metadata);
    fireEvent.keyDown(metadata, { key: "End" });
    expect(document.activeElement).toHaveAccessibleName("replicas");
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toHaveAccessibleName("apiVersion");
  });

  it("goes to an entry's line on Enter or a click, and marks it selected", () => {
    const go = vi.fn();
    render(<YamlSymbolOutline yaml={DOC} onNavigate={go} />);
    fireEvent.click(screen.getByRole("treeitem", { name: "kind" }));
    expect(go).toHaveBeenLastCalledWith(2);
    expect(screen.getByRole("treeitem", { name: "kind" })).toHaveAttribute("aria-selected", "true");
    const name = screen.getByRole("treeitem", { name: "name" });
    name.focus();
    fireEvent.keyDown(name, { key: "Enter" });
    expect(go).toHaveBeenLastCalledWith(4);
  });
});

// Each key typed in the editor closed the entries the user had opened, and drew every row again.
describe("YamlSymbolOutline as the editor's text changes", () => {
  const doc = (replicas: number, above = "") =>
    `apiVersion: apps/v1\nkind: Deployment\n${above}metadata:\n  name: web\n  labels:\n    app: web\nspec:\n  replicas: ${replicas}\n  template:\n    metadata:\n      labels:\n        app: web\n`;
  const names = () => screen.getAllByRole("treeitem").map((i) => i.getAttribute("aria-label"));

  it("keeps the entries the user opened and closed as a value changes and a line comes above", () => {
    const view = render(<YamlSymbolOutline yaml={doc(1)} />);
    fireEvent.click(screen.getByRole("treeitem", { name: "labels" }));
    fireEvent.click(screen.getByRole("treeitem", { name: "template" }));
    const opened = ["apiVersion", "kind", "metadata", "name", "labels", "app", "spec", "replicas", "template", "metadata"];
    expect(names()).toEqual(opened);
    view.rerender(<YamlSymbolOutline yaml={doc(12)} />);
    expect(names()).toEqual(opened);
    view.rerender(<YamlSymbolOutline yaml={doc(12, "x: 1\n")} />);
    expect(names()).toEqual(["apiVersion", "kind", "x", ...opened.slice(2)]);
    fireEvent.click(screen.getByRole("treeitem", { name: "spec" }));
    view.rerender(<YamlSymbolOutline yaml={doc(123, "x: 1\n")} />);
    expect(names()).toEqual(["apiVersion", "kind", "x", "metadata", "name", "labels", "app", "spec"]);
  });

  it("opens a top-level section typed in, and leaves one the user closed closed", () => {
    const view = render(<YamlSymbolOutline yaml={doc(1)} />);
    fireEvent.click(screen.getByRole("treeitem", { name: "metadata" }));
    view.rerender(<YamlSymbolOutline yaml={`${doc(1)}status:\n  ready: true\n`} />);
    expect(names()).toEqual(["apiVersion", "kind", "metadata", "spec", "replicas", "template", "status", "ready"]);
  });

  it("draws an edit to a ConfigMap with 10,000 keys in well under a second", () => {
    const data = Array.from({ length: 10000 }, (_, i) => `  key-${i}: value-${i}-${"x".repeat(40)}`).join("\n");
    const yaml = `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: big\ndata:\n${data}\n`;
    const view = render(<YamlSymbolOutline yaml={yaml} />);
    expect(view.container.querySelectorAll("[role=treeitem]")).toHaveLength(10005);
    const times: number[] = [];
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      view.rerender(<YamlSymbolOutline yaml={yaml.replace("value-5-", `value-5${k}-`)} />);
      times.push(performance.now() - t0);
    }
    // 1.1 to 1.7 s each in jsdom before; the bound leaves room for a slow machine.
    expect(Math.min(...times)).toBeLessThan(400);
  });
});
