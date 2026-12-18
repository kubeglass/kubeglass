// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useAppStore } from "@/stores/appStore";
import { useFleetStore } from "@/stores/fleetStore";

import { trackPreviousNamespace } from "../previous-namespace";

describe("trackPreviousNamespace", () => {
  let stop = () => {};
  beforeEach(() => {
    useAppStore.setState({ currentContext: "prod", currentNamespace: "all", namespaceByContext: {}, addressNamespace: null } as never);
    useFleetStore.setState({ previousNamespaces: {} });
    stop = trackPreviousNamespace();
  });
  afterEach(() => stop());

  // :ns - went nowhere: nothing kept the namespace before.
  it("keeps the namespace before each change on the same cluster, whoever makes it", () => {
    useAppStore.getState().setCurrentNamespace("shop");
    expect(useFleetStore.getState().previousNamespaces).toEqual({ prod: "all" });
    useAppStore.getState().setCurrentNamespace("web");
    expect(useFleetStore.getState().previousNamespaces).toEqual({ prod: "shop" });
    // The same one again changes nothing.
    useAppStore.getState().setCurrentNamespace("web");
    expect(useFleetStore.getState().previousNamespaces).toEqual({ prod: "shop" });
  });

  it("doesn't take a switch of cluster, which opens that cluster's namespace, for a change", () => {
    useAppStore.getState().setCurrentNamespace("shop");
    useAppStore.getState().setCurrentContext("lab", "kube-system");
    expect(useFleetStore.getState().previousNamespaces).toEqual({ prod: "all" });
    useAppStore.getState().setCurrentNamespace("default");
    expect(useFleetStore.getState().previousNamespaces).toEqual({ prod: "all", lab: "kube-system" });
  });

  // :ns - went to All namespaces, which showed only until the kubeconfig's list came.
  it("doesn't take the namespace the cluster opens in, from the kubeconfig, for a change", () => {
    useAppStore.setState({ kubeconfigNamespaces: {} } as never);
    useAppStore.getState().setKubeconfigNamespaces({ prod: "shop" });
    expect(useAppStore.getState().currentNamespace).toBe("shop");
    expect(useFleetStore.getState().previousNamespaces).toEqual({});
    useAppStore.getState().setCurrentNamespace("web");
    expect(useFleetStore.getState().previousNamespaces).toEqual({ prod: "shop" });
  });

  it("stops when asked", () => {
    stop();
    useAppStore.getState().setCurrentNamespace("shop");
    expect(useFleetStore.getState().previousNamespaces).toEqual({});
  });
});
