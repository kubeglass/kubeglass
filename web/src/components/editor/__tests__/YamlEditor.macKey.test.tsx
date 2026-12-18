// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/utils", async (orig) => ({ ...(await orig<object>()), isMac: true }));
// A textarea stands in for Monaco.
vi.mock("@/components/editor/lazyMonaco", () => ({
  MonacoEditor: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <textarea aria-label="editor" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
  DiffEditor: () => null,
}));

import { YamlEditor } from "../YamlEditor";

// The key on Apply came from navigator.platform, which is deprecated and
// empty in some browsers, so a Mac could be shown Ctrl+S. It follows isMac,
// as the other key hints do.
describe("YamlEditor on a Mac", () => {
  it("shows ⌘S on Apply", () => {
    render(<YamlEditor value="a: 1" onApply={() => true} />);
    fireEvent.change(screen.getByLabelText("editor"), { target: { value: "a: 2" } });
    const apply = screen.getByRole("button", { name: "Apply YAML changes" });
    expect(apply).toHaveTextContent("⌘S");
    expect(apply).not.toHaveTextContent("Ctrl+S");
  });
});
