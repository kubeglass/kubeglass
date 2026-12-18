// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The project pages for a user who may not list namespaces, with the real
 * lists: the refused namespace list asks again every poll, and TanStack
 * puts a query that never had data back to pending meanwhile. The pages
 * stay as they were.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/map/MapView", () => ({ MapView: () => <div data-testid="map" /> }));
vi.mock("@/pages/security/AccessPage", () => ({ default: () => <div data-testid="access" /> }));

import { apiClient, ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { PermissionCheck } from "@/types";

import ProjectPage from "../ProjectPage";
import ProjectsPage from "../ProjectsPage";

const LIST = "/api/v1/objects/_core/v1/namespaces";
const namespace = (name: string) => ({ apiVersion: "v1", kind: "Namespace", metadata: { name, uid: name, labels: { "kubeglass.io/project": "shop" }, creationTimestamp: "2026-09-01T00:00:00Z" } });
/** The list's answers by ask, from the first: a status; past the last, 403. */
let listAnswers: number[] = [];
const listAsks = () => vi.mocked(apiClient.get).mock.calls.filter(([path]) => path.split("?")[0] === LIST).length;

function renderAt(path: string) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/:name" element={<ProjectPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Whether a loading skeleton showed at any time since watching began. */
function watchForSkeleton(label: string) {
  let seen = false;
  const observer = new MutationObserver(() => {
    if (document.querySelector(`[aria-label="${label}"]`)) seen = true;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return { seen: () => seen, stop: () => observer.disconnect() };
}

beforeEach(() => {
  listAnswers = [];
  // Lists every 300 ms; no watch.
  useAppStore.setState({ currentContext: "dev", backendHealthy: false, pollSpeedMultiplier: 0.01, isRefreshPaused: false, allowedNamespacesByContext: { dev: ["shop-web", "shop-api", "secret"] }, clusterMarks: {}, impersonation: null });
  vi.spyOn(apiClient, "get").mockImplementation(async (path: string) => {
    const bare = path.split("?")[0]!;
    if (bare === LIST) {
      // A round trip, as the API server's refusal takes: long enough for the pending state in between to render.
      await new Promise((resolve) => setTimeout(resolve, 60));
      const status = listAnswers[listAsks() - 1] ?? 403;
      throw status === 403
        ? new ApiError(403, "Forbidden", { error: "forbidden", message: "namespaces is forbidden" })
        : new ApiError(status, "Internal Server Error", { error: "internal_error", message: "etcdserver: request timed out" });
    }
    const named = /^\/api\/v1\/namespaces\/([^/]+)$/.exec(bare)?.[1];
    if (named === "secret") {
      // One the user may not read, which asks again each poll too.
      await new Promise((resolve) => setTimeout(resolve, 60));
      throw new ApiError(403, "Forbidden", { error: "forbidden", message: "namespaces \"secret\" is forbidden" });
    }
    if (named) return { data: namespace(named) };
    if (bare.startsWith("/api/v1/objects/")) return { data: [] };
    if (bare === "/api/v1/problems") return { data: [] };
    if (bare === "/api/v1/changes") return { data: { changes: [], total: 0, since: "2026-09-01T00:00:00Z", history: { state: "done" } } };
    return undefined;
  });
  vi.spyOn(apiClient, "post").mockImplementation(async (_path: string, body: unknown) => ({
    data: { user: "u", results: (body as { checks: PermissionCheck[] }).checks.map((c) => ({ ...c, allowed: false })) },
  }));
});

afterEach(() => {
  useAppStore.setState({ pollSpeedMultiplier: 1 });
  vi.restoreAllMocks();
});

describe("the project pages while the refused namespace list asks again", () => {
  it("keep a project's page as it is: no skeleton, nothing put back in place", async () => {
    renderAt("/projects/shop");
    const heading = await screen.findByRole("heading", { level: 1, name: "shop" });
    const note = await screen.findByRole("note");
    expect(note).toHaveTextContent("Your user isn't allowed to read secret");
    const skeleton = watchForSkeleton("Loading the project");
    const before = listAsks();
    await waitFor(() => expect(listAsks()).toBeGreaterThanOrEqual(before + 3), { timeout: 4000 });
    skeleton.stop();
    expect(skeleton.seen()).toBe(false);
    // The same elements: the page wasn't put back in place.
    expect(screen.getByRole("heading", { level: 1, name: "shop" })).toBe(heading);
    expect(screen.getByRole("note")).toBe(note);
  });

  it("keep a project's page as it is when the list fails once after it was refused", async () => {
    // Refused, then the API server fails (and fails the retry a 5xx gets), then refused again.
    listAnswers = [403, 500, 500];
    renderAt("/projects/shop");
    const heading = await screen.findByRole("heading", { level: 1, name: "shop" });
    const note = await screen.findByRole("note");
    const skeleton = watchForSkeleton("Loading the project");
    await waitFor(() => expect(listAsks()).toBeGreaterThanOrEqual(4), { timeout: 8000 });
    skeleton.stop();
    expect(skeleton.seen()).toBe(false);
    expect(screen.queryByText("Couldn't load the namespaces")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "shop" })).toBe(heading);
    expect(screen.getByRole("note")).toBe(note);
    // Its namespaces, still listed.
    expect(screen.getByRole("link", { name: "shop-web" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "shop-api" })).toBeInTheDocument();
  }, 12_000);

  it("keep the Projects page's rows and its note", async () => {
    renderAt("/projects");
    const row = await screen.findByRole("link", { name: "shop" });
    const note = await screen.findByRole("note");
    const before = listAsks();
    await waitFor(() => expect(listAsks()).toBeGreaterThanOrEqual(before + 3), { timeout: 4000 });
    expect(screen.getByRole("link", { name: "shop" })).toBe(row);
    expect(screen.getByRole("note")).toBe(note);
  });
});
