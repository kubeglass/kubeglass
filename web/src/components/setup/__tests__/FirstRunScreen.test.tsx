// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

const launch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/demo", () => ({ launchDemoWorkspace: launch }));

import { FirstRunScreen } from "../FirstRunScreen";

const setup = { reason: "The kubeconfig file has no current context.", kubeconfigPath: "/home/me/.kube/config", contexts: ["kind-dev", "prod"] };
const renderScreen = (ui: ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>);

describe("FirstRunScreen", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("offers the kubeconfig's contexts, a kubeconfig to paste or upload, and sample data, without the app around it", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ context: "prod" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = renderScreen(<FirstRunScreen mode="setup" setup={setup} />);
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Connect a Kubernetes cluster");
    expect(screen.getByRole("heading", { name: "Use your kubeconfig" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Paste or upload a kubeconfig" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Try it with sample data" })).toBeInTheDocument();
    // Use says what it changes: kubectl's current context too.
    expect(screen.getByText(/Use makes it the kubeconfig's current context, as kubectl config use-context does/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Use prod" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Opening prod…"));
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/setup/use-context", expect.objectContaining({ method: "POST", body: JSON.stringify({ context: "prod" }) }));
    expect(await axe(container)).toHaveNoViolations();
  });

  // KubeGlass starts on any context it can use, so here none could be. The
  // screen said only "no current one KubeGlass can use. Pick one", without
  // why or which is current, and Use on a broken one spun for good.
  it("says why each context can't be used, marks the current one, and offers Use only where it can work", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    const broken = {
      reason: "None of the kubeconfig's contexts can be used. Its current context, work, can't be used because the client certificate ~/.kube/work.crt doesn't exist.",
      kubeconfigPath: "/home/me/.kube/config",
      contexts: ["lab", "work"],
      currentContext: "work",
      problems: { lab: 'its cluster entry "lab" isn\'t in the kubeconfig', work: "the client certificate ~/.kube/work.crt doesn't exist" },
    };
    renderScreen(<FirstRunScreen mode="setup" setup={broken} />);
    expect(screen.getByText("None of its 2 contexts can be used:")).toBeInTheDocument();
    expect(screen.getByText("the client certificate ~/.kube/work.crt doesn't exist")).toBeInTheDocument();
    expect(screen.getByText('its cluster entry "lab" isn\'t in the kubeconfig')).toBeInTheDocument();
    const work = screen.getByTitle("work").closest("li")!;
    expect(work).toHaveTextContent("current");
    expect(screen.getByTitle("lab").closest("li")).not.toHaveTextContent("current");
    expect(screen.queryByRole("button", { name: /^Use / })).toBeNull();
    expect(screen.getByText(/Fix the kubeconfig and KubeGlass opens by itself/)).toBeInTheDocument();
  });

  it("says why the server refused a pick, on its row, instead of spinning", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "unusable_context", message: "prod can't be used because its user entry \"prod\" isn't in the kubeconfig. The kubeconfig wasn't changed." }), { status: 400 })));
    renderScreen(<FirstRunScreen mode="setup" setup={setup} />);
    fireEvent.click(screen.getByRole("button", { name: "Use prod" }));
    const row = screen.getByTitle("prod").closest("li")!;
    await waitFor(() => expect(row).toHaveTextContent("The kubeconfig wasn't changed."));
    expect(screen.queryByText(/Opening prod/)).toBeNull();
  });

  it("says it couldn't open a picked context when the server still waits for a cluster", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const fetchMock = vi.fn(async (url: string) => (url.endsWith("/use-context")
        ? new Response(JSON.stringify({ context: "prod" }), { status: 200 })
        : new Response(JSON.stringify({ waitingForCluster: true, reason: "The kubeconfig file could not be used.", contexts: ["kind-dev", "prod"], problems: { prod: "it has no cluster to connect to" } }), { status: 200 })));
      vi.stubGlobal("fetch", fetchMock);
      renderScreen(<FirstRunScreen mode="setup" setup={setup} />);
      fireEvent.click(screen.getByRole("button", { name: "Use prod" }));
      await vi.waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Opening prod…"));
      for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("KubeGlass still can't open prod: it has no cluster to connect to."));
      expect(screen.queryByText(/Opening prod/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // A kubeconfig that isn't valid YAML got the local-cluster commands, whose
  // tools fail on the same file, and pasting a new one failed on it too.
  it("says how to fix or move aside a kubeconfig that can't be read, without local cluster commands", () => {
    const unreadable = {
      reason: "~/.kube/config can't be read (yaml: line 6: did not find expected key), so kubectl can't read it either. Fix it, or move it aside: mv ~/.kube/config ~/.kube/config.broken.",
      kubeconfigPath: "/home/me/.kube/config",
      contexts: [],
      unreadable: true,
      moveAside: "mv ~/.kube/config ~/.kube/config.broken",
    };
    renderScreen(<FirstRunScreen mode="setup" setup={unreadable} />);
    expect(screen.getByText(unreadable.reason)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy \"mv ~/.kube/config ~/.kube/config.broken\"" })).toBeInTheDocument();
    expect(screen.queryByText("kind create cluster")).toBeNull();
    expect(screen.queryByText(/Start a local cluster/)).toBeNull();
  });

  it("moves a kubeconfig that can't be read aside before saving a pasted one, once asked", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ context: "kind-dev", movedTo: "/home/me/.kube/config.broken-20261023-061500" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    renderScreen(<FirstRunScreen mode="setup" setup={{ ...setup, contexts: [], unreadable: true, moveAside: "mv ~/.kube/config ~/.kube/config.broken" }} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "apiVersion: v1\nkind: Config\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Add cluster" }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Move the kubeconfig aside" })).toHaveTextContent("/home/me/.kube/config can't be read");
    fireEvent.click(screen.getByRole("button", { name: "Move it aside and save" }));
    await waitFor(() => expect(screen.getByText("The kubeconfig that couldn't be read is now /home/me/.kube/config.broken-20261023-061500.")).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/setup/kubeconfig", expect.objectContaining({ body: JSON.stringify({ kubeconfig: "apiVersion: v1\nkind: Config\n", moveAside: true }) }));
    expect(screen.getByText("Opening the new cluster…")).toBeInTheDocument();
  });

  // "More ways to connect" opened Clusters › Add cluster, whose every
  // method fails in setup mode (its API answers 503 there). It shows the
  // cloud CLIs' commands here instead: they write the kubeconfig, which
  // setup mode picks up by itself.
  it("shows the cloud CLIs' commands under More ways to connect, without leaving the screen", () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    renderScreen(<FirstRunScreen mode="setup" setup={{ ...setup, contexts: [] }} />);
    expect(screen.queryByRole("link", { name: /More ways to connect/ })).toBeNull();
    const more = screen.getByRole("button", { name: "More ways to connect" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("aws eks update-kubeconfig --name <cluster> --region <region>")).toBeInTheDocument();
    expect(screen.getByText("gcloud container clusters get-credentials <cluster> --region <region>")).toBeInTheDocument();
    expect(screen.getByText("az aks get-credentials --name <cluster> --resource-group <group>")).toBeInTheDocument();
    expect(screen.getByText(/Clusters › Add cluster has the other ways/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows how to start a local cluster when the kubeconfig has no contexts", () => {
    renderScreen(<FirstRunScreen mode="setup" setup={{ ...setup, reason: "There is no kubeconfig file yet.", contexts: [] }} />);
    expect(screen.getByText(/There is no kubeconfig file yet/)).toBeInTheDocument();
    expect(screen.getByText("kind create cluster")).toBeInTheDocument();
  });

  it("says when it can't reach the server, and starts sample data", () => {
    const onRetry = vi.fn();
    renderScreen(<FirstRunScreen mode="noServer" onRetry={onRetry} retrying={false} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("KubeGlass can't reach its server");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Explore with sample data" }));
    expect(launch).toHaveBeenCalled();
  });
});
