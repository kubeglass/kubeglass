// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useSearchParams } from "react-router";
import { describe, expect, it } from "vitest";

import { useBoolSearchParam, useSearchParam } from "@/hooks/useSearchParam";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";

type Tab = "pods" | "services" | "ingress";
const VALID: readonly Tab[] = ["pods", "services", "ingress"];

function wrapper(initialEntry = "/"): ({ children }: { children: ReactNode }) => ReactNode {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <MemoryRouter initialEntries={[initialEntry]}>{children}</MemoryRouter>;
  };
}

describe("useTabSearchParam", () => {
  it("returns fallback when no param is present", () => {
    const { result } = renderHook(() => useTabSearchParam<Tab>("tab", "pods", VALID), {
      wrapper: wrapper(),
    });
    expect(result.current[0]).toBe("pods");
  });

  it("returns value from URL search param", () => {
    const { result } = renderHook(() => useTabSearchParam<Tab>("tab", "pods", VALID), {
      wrapper: wrapper("/?tab=services"),
    });
    expect(result.current[0]).toBe("services");
  });

  it("falls back when URL param is invalid", () => {
    const { result } = renderHook(() => useTabSearchParam<Tab>("tab", "pods", VALID), {
      wrapper: wrapper("/?tab=bogus"),
    });
    expect(result.current[0]).toBe("pods");
  });

  it("updates URL when setValue is called", () => {
    const { result } = renderHook(
      () => ({
        tab: useTabSearchParam<Tab>("tab", "pods", VALID),
        searchParams: useSearchParams(),
      }),
      { wrapper: wrapper() },
    );

    act(() => {
      result.current.tab[1]("services");
    });

    expect(result.current.tab[0]).toBe("services");
    expect(result.current.searchParams[0].get("tab")).toBe("services");
  });

  it("removes param from URL when set to fallback value", () => {
    const { result } = renderHook(
      () => ({
        tab: useTabSearchParam<Tab>("tab", "pods", VALID),
        searchParams: useSearchParams(),
      }),
      { wrapper: wrapper("/?tab=services") },
    );

    act(() => {
      result.current.tab[1]("pods");
    });

    expect(result.current.tab[0]).toBe("pods");
    expect(result.current.searchParams[0].get("tab")).toBeNull();
  });

  it("preserves other search params when updating tab", () => {
    const { result } = renderHook(
      () => ({
        tab: useTabSearchParam<Tab>("tab", "pods", VALID),
        searchParams: useSearchParams(),
      }),
      { wrapper: wrapper("/?q=test&tab=pods") },
    );

    act(() => {
      result.current.tab[1]("ingress");
    });

    expect(result.current.searchParams[0].get("q")).toBe("test");
    expect(result.current.searchParams[0].get("tab")).toBe("ingress");
  });

  it("works without validValues (accepts any string)", () => {
    const { result } = renderHook(
      () => useTabSearchParam("tab", "default"),
      { wrapper: wrapper("/?tab=anything") },
    );
    expect(result.current[0]).toBe("anything");
  });

  it("handles custom param name", () => {
    const { result } = renderHook(
      () => useTabSearchParam<Tab>("view", "pods", VALID),
      { wrapper: wrapper("/?view=ingress") },
    );
    expect(result.current[0]).toBe("ingress");
  });

  it("setter identity is stable across renders", () => {
    const { result, rerender } = renderHook(
      () => useTabSearchParam<Tab>("tab", "pods", VALID),
      { wrapper: wrapper() },
    );
    const firstSetter = result.current[1];
    rerender();
    expect(result.current[1]).toBe(firstSetter);
  });

  it("handles empty string param (falls back)", () => {
    const { result } = renderHook(
      () => useTabSearchParam<Tab>("tab", "pods", VALID),
      { wrapper: wrapper("/?tab=") },
    );
    expect(result.current[0]).toBe("pods");
  });

  it("preserves the requested tab when related filters are cleared in the same update", () => {
    const { result } = renderHook(
      () => {
        const [activeTab] = useTabSearchParam<Tab>("tab", "pods", VALID);
        const [filter] = useSearchParam("q");
        const [regex] = useBoolSearchParam("regex");
        const [searchParams, setSearchParams] = useSearchParams();

        const setActiveTab = (nextTab: Tab) => {
          setSearchParams((prev) => {
            const next = new URLSearchParams(prev);
            if (nextTab === "pods") {
              next.delete("tab");
            } else {
              next.set("tab", nextTab);
            }
            next.delete("q");
            next.delete("regex");
            return next;
          }, { replace: true });
        };

        return { activeTab, filter, regex, searchParams, setActiveTab };
      },
      { wrapper: wrapper("/?q=test&regex=1") },
    );

    act(() => {
      result.current.setActiveTab("services");
    });

    expect(result.current.activeTab).toBe("services");
    expect(result.current.searchParams.get("tab")).toBe("services");
    expect(result.current.filter).toBe("");
    expect(result.current.regex).toBe(false);
    expect(result.current.searchParams.get("q")).toBeNull();
    expect(result.current.searchParams.get("regex")).toBeNull();
  });

  it("keeps both of two changes made in one event", () => {
    const { result } = renderHook(
      () => ({
        tab: useTabSearchParam<Tab>("tab", "pods", VALID),
        sub: useTabSearchParam<"logs" | "events">("sub", "logs", ["logs", "events"]),
        q: useSearchParam("q"),
      }),
      { wrapper: wrapper("/?q=web&sub=events") },
    );

    act(() => {
      result.current.tab[1]("services");
      result.current.sub[1]("logs");
      result.current.q[1]("api");
    });

    expect(result.current.tab[0]).toBe("services");
    expect(result.current.sub[0]).toBe("logs");
    expect(result.current.q[0]).toBe("api");
  });
});
