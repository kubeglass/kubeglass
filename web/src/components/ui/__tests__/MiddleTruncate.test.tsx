// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { distinctTailMax, MiddleTruncate, splitTail } from "../MiddleTruncate";

describe("splitTail", () => {
  // Cut at the end, two replicas read "notification-svc-8f7e6d5c4-kl0…" alike.
  it("keeps a pod's suffix and a cluster's region in sight", () => {
    expect(splitTail("notification-svc-8f7e6d5c4-kl012")).toEqual(["notification-svc-8f7e6d5c4", "-kl012"]);
    expect(splitTail("shopkube-prod-us-east-1")).toEqual(["shopkube-prod", "-us-east-1"]);
    expect(splitTail("postgres-primary-statefulset-0")).toEqual(["postgres-primary-statefulset", "-0"]);
    expect(splitTail("Pod/api-gateway-7b9f4c6d8-kp7mn")).toEqual(["Pod/api-gateway-7b9f4c6d8", "-kp7mn"]);
  });

  it("leaves short names and names of one word whole", () => {
    expect(splitTail("api-gateway")).toEqual(["api-gateway", ""]);
    expect(splitTail("averyveryverylongnamewithoutanybreaks")).toEqual(["averyveryverylongnamewithoutanybreaks", ""]);
  });

  it("keeps the last characters when the last word alone is too long", () => {
    expect(splitTail("web-averyveryverylongsuffix12345")).toEqual(["web-averyveryverylon", "gsuffix12345"]);
  });
});

describe("distinctTailMax", () => {
  // On a phone the cluster pill read "sh… -us-east-1" for prod, staging and dev alike.
  it("keeps more of the end when other names end the same", () => {
    const clusters = ["shopkube-prod-us-east-1", "shopkube-staging-us-east-1", "shopkube-dev-us-east-1"];
    const max = distinctTailMax("shopkube-staging-us-east-1", clusters);
    expect(splitTail("shopkube-staging-us-east-1", max)[1]).toBe("-staging-us-east-1");
    expect(splitTail("shopkube-prod-us-east-1", distinctTailMax("shopkube-prod-us-east-1", clusters))[1]).toBe("-prod-us-east-1");
  });

  it("keeps the usual end when no other name ends the same", () => {
    expect(distinctTailMax("shopkube-prod-us-east-1", ["shopkube-prod-us-east-1", "lab-eu-west-1"])).toBe(12);
  });
});

describe("MiddleTruncate", () => {
  // In the phone cluster pill the end took all the room and the start
  // vanished, ellipsis and all: "-prod-us-east-1" with nothing before it.
  it("keeps room for the start's ellipsis however long the end is", () => {
    render(<MiddleTruncate text="shopkube-staging-us-east-1" max={18} />);
    expect(document.querySelector("[data-mt-head]")).toHaveClass("truncate", "min-w-3");
  });

  it("is read whole once, and shows two halves", () => {
    render(<a href="/x"><MiddleTruncate text="notification-svc-8f7e6d5c4-kl012" /></a>);
    expect(screen.getByRole("link")).toHaveAccessibleName("notification-svc-8f7e6d5c4-kl012");
    const shown = [...document.querySelectorAll("[aria-hidden]")].map((e) => e.textContent);
    expect(shown).toEqual(["notification-svc-8f7e6d5c4", "-kl012"]);
    expect(document.querySelector("[data-full]")).toHaveAttribute("data-full", "notification-svc-8f7e6d5c4-kl012");
  });
});
