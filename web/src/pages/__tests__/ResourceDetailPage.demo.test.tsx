// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * In the demo, an Event, a NetworkPolicy and an IngressClass open on their
 * own pages. The demo used to answer their page's request with the kind's
 * list, and the page's actions menu broke on it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { getDemoResponse } from "@/lib/demo-data";
import { setDemoMode } from "@/lib/demoMode";

import { ResourceDetailPage } from "../ResourceDetailPage";

/** Shows what broke the page instead of leaving the test with an uncaught error. */
class Crash extends Component<{ children: ReactNode }, { error?: Error }> {
  override state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override render() {
    return this.state.error ? <p>crashed: {this.state.error.message}</p> : this.props.children;
  }
}

/** The first object the demo lists of the kind. */
function firstOf(resource: string, group: string) {
  const kind = currentRegistry().resolve(resource)!;
  const list = getDemoResponse<{ data: { metadata: { name: string; namespace?: string } }[] }>(`/api/v1/objects/${group}/v1/${resource}`).data;
  return { kind, ...list[0]!.metadata };
}

beforeAll(() => setDemoMode(true));
afterAll(() => setDemoMode(false));

describe("a demo object's page", () => {
  it.each([
    ["events", "_core"],
    ["networkpolicies", "networking.k8s.io"],
    ["ingressclasses", "networking.k8s.io"],
  ])("opens the first of the demo's %s", async (resource, group) => {
    const { kind, namespace, name } = firstOf(resource, group);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/"]}>
          <Crash>
            <ResourceDetailPage route={detailRoute(kind, namespace, name)} />
          </Crash>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    // The object's own heading, as the e2e scan waits for it: the heading of a page that couldn't load names the object too.
    await waitFor(() => expect(document.querySelector(`h1[title="${name}"]`)).not.toBeNull(), { timeout: 5000 });
    expect(screen.queryByText(/^crashed:/)).toBeNull();
  });
});
