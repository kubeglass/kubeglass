// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { ingressClassProblem } from "../IngressOverview";

const cls = (name: string, isDefault = false) => ({ metadata: { name, annotations: (isDefault ? { "ingressclass.kubernetes.io/is-default-class": "true" } : {}) as Record<string, string> } });

describe("ingressClassProblem", () => {
  it("says only a controller for Ingresses without a class will serve one in a cluster with no class", () => {
    expect(ingressClassProblem(undefined, [])).toEqual({ text: expect.stringMatching(/names no ingress class and the cluster has none, so only a controller that serves Ingresses without a class/) });
  });

  it("says nothing of an Ingress that has an address: a controller serves it", () => {
    expect(ingressClassProblem(undefined, [], { addressed: true })).toBeUndefined();
    expect(ingressClassProblem(undefined, [cls("a"), cls("b")], { addressed: true })).toBeUndefined();
    expect(ingressClassProblem("gce", [], { addressed: true })).toBeUndefined();
  });

  it("doesn't look for the class of the old annotation among the IngressClasses", () => {
    // GKE: kubernetes.io/ingress.class: gce, and no IngressClass objects.
    expect(ingressClassProblem("gce", [], { annotated: true })).toBeUndefined();
  });

  it("names the default class an Ingress without one gets", () => {
    expect(ingressClassProblem(undefined, [cls("traefik"), cls("nginx", true)])).toEqual({ text: "", defaultClass: "nginx" });
  });

  it("says when no class is the default, or the one named isn't there", () => {
    expect(ingressClassProblem(undefined, [cls("a"), cls("b")])?.text).toMatch(/none of the cluster's \(a, b\) is the default/);
    expect(ingressClassProblem("nginx", [cls("traefik")])).toEqual({ text: expect.stringMatching(/no IngressClass named nginx/), definite: true });
    expect(ingressClassProblem("nginx", [cls("nginx")])).toBeUndefined();
  });

  it("says nothing when the classes can't be read", () => {
    expect(ingressClassProblem(undefined, undefined)).toBeUndefined();
  });
});
