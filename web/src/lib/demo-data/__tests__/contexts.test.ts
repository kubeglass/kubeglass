// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it } from "vitest";

import { getDemoResponse } from "@/lib/demo-data";
import { useAppStore } from "@/stores/appStore";
import type { KubeContext } from "@/types";

import { DEMO_PRIMARY } from "../connect";

describe("demo contexts", () => {
  afterEach(() => useAppStore.setState(useAppStore.getInitialState(), true));

  // A context opens in its kubeconfig namespace now, and the sample data's
  // first cluster named production: a fresh demo tab opened there, though
  // the sample's Overview is of every namespace.
  it("open the sample data on All namespaces", () => {
    const contexts = getDemoResponse<{ data: KubeContext[] }>("/api/v1/contexts").data;
    const store = useAppStore.getState();
    store.setKubeconfigNamespaces(Object.fromEntries(contexts.flatMap((c) => (c.namespace ? [[c.name, c.namespace]] : []))));
    store.setCurrentContext(DEMO_PRIMARY);
    expect(useAppStore.getState().currentNamespace).toBe("all");
  });
});
