// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ErrorReason } from "../ErrorReason";

describe("ErrorReason", () => {
  // On a phone the field's name was cut off with no way to read it.
  it("shows a first line of usual length whole, with nothing to open", () => {
    const reason = "Deployment in version \"v1\" cannot be handled as a Deployment: json: cannot unmarshal string into Go struct field Deployment.spec.replicas of type int32";
    render(<ErrorReason text={reason} />);
    const line = screen.getByText(reason);
    expect(line.className).not.toContain("line-clamp");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows the first line and the rest when asked for", () => {
    render(<ErrorReason text={"admission webhook denied the request\nrule: require-labels\nmissing: app"} />);
    expect(screen.getByText("admission webhook denied the request")).toBeInTheDocument();
    expect(screen.queryByText(/rule: require-labels/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(screen.getByText(/rule: require-labels/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
  });
});
