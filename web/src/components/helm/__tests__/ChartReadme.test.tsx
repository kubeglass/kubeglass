// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ChartReadme, readmeLines } from "../ChartReadme";

describe("readmeLines", () => {
  it("finds headings, but not in fenced code", () => {
    expect(readmeLines("# Podinfo\ntext\n```sh\n# a comment\n```\n## Values ##")).toEqual([
      { text: "Podinfo", heading: 1 },
      { text: "text" },
      { text: "```sh" },
      { text: "# a comment" },
      { text: "```" },
      { text: "Values", heading: 2 },
    ]);
  });
});

describe("ChartReadme", () => {
  it("bolds headings and shows markup as text", () => {
    const { container } = render(<ChartReadme name="README.md" text={'# Podinfo\n<img src=x onerror="alert(1)">\n<script>alert(1)</script>'} truncated />);
    expect(screen.getByRole("heading", { level: 1, name: "Podinfo" })).toBeInTheDocument();
    expect(container.querySelector("img, script")).toBeNull();
    expect(screen.getByText(/<img src=x onerror/)).toBeInTheDocument();
    expect(screen.getByText(/longer than 1 MiB/)).toBeInTheDocument();
  });

  it("says when there is no README", () => {
    render(<ChartReadme text="  " />);
    expect(screen.getByText("This chart version has no README.")).toBeInTheDocument();
  });
});
