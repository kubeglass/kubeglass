// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, render } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { type LogAddress, useLogAddress } from "../useLogAddress";

function Probe({ onAddress }: { onAddress: (address: LogAddress) => void }) {
  const address = useLogAddress();
  useEffect(() => onAddress(address));
  return null;
}

describe("useLogAddress", () => {
  it("reads the view the address has now, not the one it had when the page opened", () => {
    let address: LogAddress | undefined;
    render(
      <MemoryRouter initialEntries={["/resources/pods/shop/web-1?tab=logs&filter=timeout"]}>
        <Probe onAddress={(a) => { address = a; }} />
      </MemoryRouter>,
    );
    expect(address!.read()).toEqual({ filter: "timeout" });
    // The reader filters for errors; a viewer that opens next starts there.
    act(() => address!.save({ filter: "error", level: "ERROR" }));
    expect(address!.read()).toEqual({ filter: "error", level: "ERROR" });
  });

  it("links to a line under the base path", () => {
    let address: LogAddress | undefined;
    render(
      <MemoryRouter basename="/kubeglass" initialEntries={["/kubeglass/resources/pods/shop/web-1?tab=logs"]}>
        <Probe onAddress={(a) => { address = a; }} />
      </MemoryRouter>,
    );
    expect(address!.lineHref(Date.UTC(2026, 9, 11, 12))).toMatch(/^\/kubeglass\/resources\/pods\/shop\/web-1\?tab=logs&at=/);
  });
});
