// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DryRunVerdict } from "../DryRunVerdict";

describe("DryRunVerdict", () => {
  // The server checks the objects in what is left of the request's time.
  it("says the request ran out of time to check the objects, not that the cluster failed", () => {
    render(<DryRunVerdict check={{ checked: 0, problems: [], skipped: "time", unchecked: "there was no time left in the request to check the objects; run the dry run again" }} accepted="ok" namespace="shop" action="install" />);
    expect(screen.getByRole("status")).toHaveTextContent("Helm rendered it, but the request ran out of time before the cluster checked every object. Run the dry run again to check them.");
  });

  it("names each field another tool owns, and offers to take them over", () => {
    const onTakeOver = vi.fn();
    render(<DryRunVerdict check={{ checked: 2, problems: [{ kind: "Deployment", name: "web", namespace: "shop", message: "Apply failed with 2 conflicts", conflicts: [{ field: ".spec.replicas", manager: "kubectl-scale" }, { field: ".spec.template.spec.containers[name=\"web\"].image" }] }] }} accepted="ok" namespace="shop" action="upgrade" onTakeOver={onTakeOver} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(".spec.replicas, which kubectl-scale owns");
    expect(alert).toHaveTextContent(".spec.template.spec.containers[name=\"web\"].image, which another tool owns");
    fireEvent.click(screen.getByRole("button", { name: "Check again, taking over these fields" }));
    expect(onTakeOver).toHaveBeenCalled();
  });

  // The API server lists a conflict per manager, so two managers that own a field name it twice.
  it("names a field each manager that owns it", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(<DryRunVerdict check={{ checked: 1, problems: [{ kind: "Deployment", name: "web", namespace: "shop", message: "Apply failed with 2 conflicts", conflicts: [{ field: ".spec.replicas", manager: "kubectl-scale" }, { field: ".spec.replicas", manager: "hpa-tool" }] }] }} accepted="ok" namespace="shop" action="upgrade" />);
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(".spec.replicas, which kubectl-scale owns");
      expect(alert).toHaveTextContent(".spec.replicas, which hpa-tool owns");
      expect(errors.mock.calls.filter((c) => String(c[0]).includes("same key"))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it("offers no take-over for an install, which can't", () => {
    render(<DryRunVerdict check={{ checked: 1, problems: [{ kind: "Deployment", name: "web", message: "Apply failed", conflicts: [{ field: ".spec.replicas", manager: "kubectl" }] }] }} accepted="ok" namespace="shop" action="install" />);
    expect(screen.getByRole("alert")).toHaveTextContent(".spec.replicas, which kubectl owns");
    expect(screen.queryByRole("button")).toBeNull();
  });
});
