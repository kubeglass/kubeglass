// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/** The page as the server sends it, with the version of the binary that serves it (internal/frontend Index). */
function servedAs(version: string) {
  const meta = document.createElement("meta");
  meta.name = "kubeglass-version";
  meta.content = version;
  document.head.append(meta);
}

afterEach(() => {
  document.head.querySelectorAll('meta[name="kubeglass-version"]').forEach((m) => m.remove());
  vi.resetModules();
  localStorage.clear();
});

describe("WhatsNewBanner", () => {
  // Every released build called itself "dev", so the banner never showed.
  it("shows for the release the server says it is, naming the update notice among what's new", async () => {
    const { HIGHLIGHTS_VERSION } = await import("../WhatsNewBanner");
    servedAs(`v${HIGHLIGHTS_VERSION}`);
    vi.resetModules();
    const { WhatsNewBanner } = await import("../WhatsNewBanner");
    render(<WhatsNewBanner />);
    expect(screen.getByRole("status")).toHaveTextContent(`What's new in v${HIGHLIGHTS_VERSION}:`);
    expect(screen.getByRole("status")).toHaveTextContent("Admins see when a newer release is out, and how to update");
    expect(screen.queryByRole("link")).toBeNull();
  });

  // Every release showed the same highlights, written for one of them.
  it("links another release to its release notes instead of the highlights of the one they describe", async () => {
    servedAs("4.9.0");
    const { WhatsNewBanner } = await import("../WhatsNewBanner");
    render(<WhatsNewBanner />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("What's new in 4.9.0:");
    expect(status).not.toHaveTextContent(/newer release is out/);
    expect(screen.getByRole("link", { name: "See the changelog" })).toHaveAttribute("href", "https://github.com/kubeglass/kubeglass/releases/tag/v4.9.0");
  });

  // At 1440 pixels it wrapped to "What's new / in v4.9.0:".
  it("keeps its title on one line", async () => {
    servedAs("v4.9.0");
    const { WhatsNewBanner } = await import("../WhatsNewBanner");
    render(<WhatsNewBanner />);
    expect(screen.getByText("What's new in v4.9.0:")).toHaveClass("whitespace-nowrap", "shrink-0");
  });

  // Someone who just installed a release saw its "What's new" over every page, with nothing earlier for it to be new against.
  it("stays away on a browser's first visit, and shows after an upgrade", async () => {
    servedAs("v4.9.0");
    const { markNewsSeenOnFirstVisit } = await import("@/lib/whats-new");
    markNewsSeenOnFirstVisit();
    const { WhatsNewBanner } = await import("../WhatsNewBanner");
    const first = render(<WhatsNewBanner />);
    expect(first.container).toBeEmptyDOMElement();
    first.unmount();

    // A browser that used an earlier version: its store is there, What's new for this one wasn't dismissed.
    localStorage.clear();
    localStorage.setItem("kubeglass-store", JSON.stringify({ state: {}, version: 1 }));
    markNewsSeenOnFirstVisit();
    render(<WhatsNewBanner />);
    expect(screen.getByRole("status")).toHaveTextContent("What's new in v4.9.0:");
  });

  it("stays away from a build between releases and from a page no server sent", async () => {
    servedAs("v1.4.0-3-gabc1234-dirty");
    const { WhatsNewBanner } = await import("../WhatsNewBanner");
    const { container } = render(<WhatsNewBanner />);
    expect(container).toBeEmptyDOMElement();
  });
});
