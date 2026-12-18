// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Extensions } from "@/lib/extensions";

const state = vi.hoisted(() => ({ ext: undefined as Extensions | undefined, demo: false }));
vi.mock("@/hooks/useExtensions", async (orig) => ({
  ...(await orig<object>()),
  useExtensions: () => ({ data: state.ext }),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), isDemoMode: () => state.demo }));

import { ExtensionLinks } from "@/components/extensions/ExtensionLinks";
import { ExtensionPanels } from "@/components/extensions/ExtensionPanels";
import { useExtensionHotkeys } from "@/components/extensions/useExtensionHotkeys";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";

const deployments = currentRegistry().resolve("deployments")!;
const web = { apiVersion: "apps/v1", metadata: { name: "web", namespace: "shop", labels: { team: "payments", app: "web" } }, spec: { template: { spec: { containers: [{ name: "web", image: "web:1" }] } } } };

function wrap(path = "/") {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={[path]}>{children}</MemoryRouter></QueryClientProvider>;
  };
}

afterEach(() => {
  state.ext = undefined;
  state.demo = false;
  useAppStore.setState({ currentContext: "", currentNamespace: "all", commandPaletteOpen: false });
});

describe("ExtensionPanels", () => {
  it("frames an allowed page in a sandbox, and lists fields", () => {
    useAppStore.setState({ currentContext: "prod-us" });
    state.ext = {
      path: "", found: true, allowedOrigins: ["https://grafana.example.com"],
      panels: [
        { name: "CPU", kinds: ["Deployment"], iframe: "https://grafana.example.com/d-solo/w?var-ns={namespace}&var-app={name}&panelId=2", height: 240 },
        { name: "Ownership", kinds: ["*"], fields: [{ name: "Team", path: ".metadata.labels.team" }, { name: "Image", path: ".spec.template.spec.containers[0].image" }, { name: "Owner", path: ".metadata.labels.owner" }] },
        { name: "Elsewhere", kinds: ["Deployment"], iframe: "https://evil.example.com/x" },
        { name: "Not here", kinds: ["Deployment"], fields: [{ name: "x", path: ".spec" }], when: { contexts: ["staging"] } },
      ],
    };
    render(<ExtensionPanels kind={deployments} obj={web} />, { wrapper: wrap() });
    const frame = screen.getByTitle("CPU");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame.getAttribute("src")).toBe("https://grafana.example.com/d-solo/w?var-ns=shop&var-app=web&panelId=2");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.style.height).toBe("240px");
    expect(screen.getByRole("link", { name: /Open/ })).toHaveAttribute("rel", "noopener noreferrer");

    const ownership = screen.getByRole("region", { name: "Ownership" });
    expect(within(ownership).getByText("payments")).toBeInTheDocument();
    expect(within(ownership).getByText("web:1")).toBeInTheDocument();
    expect(within(ownership).getByText("–")).toBeInTheDocument();

    // The file allows grafana.example.com only, so evil.example.com gets no iframe.
    const elsewhere = screen.getByRole("region", { name: "Elsewhere" });
    expect(within(elsewhere).queryByTitle("Elsewhere")).toBeNull();
    expect(within(elsewhere).getByText("https://evil.example.com isn't in the file's allowedOrigins.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Not here" })).toBeNull();
  });

  it("loads no other site in demo mode", () => {
    state.demo = true;
    state.ext = { path: "", found: true, allowedOrigins: ["https://grafana.example.com"], panels: [{ name: "CPU", kinds: ["Deployment"], iframe: "https://grafana.example.com/d-solo/w" }] };
    render(<ExtensionPanels kind={deployments} obj={web} />, { wrapper: wrap() });
    expect(screen.queryByTitle("CPU")).toBeNull();
    expect(screen.getByText(/Demo mode doesn't load other sites/)).toBeInTheDocument();
  });

  it("says to reload when the page's policy refused the origin", () => {
    state.ext = { path: "", found: true, allowedOrigins: ["https://grafana.example.com"], panels: [{ name: "CPU", kinds: ["Deployment"], iframe: "https://grafana.example.com/d-solo/w" }] };
    render(<ExtensionPanels kind={deployments} obj={web} />, { wrapper: wrap() });
    act(() => {
      const e = new Event("securitypolicyviolation") as Event & { effectiveDirective: string; blockedURI: string };
      Object.assign(e, { effectiveDirective: "frame-src", violatedDirective: "frame-src", blockedURI: "https://grafana.example.com/d-solo/w" });
      document.dispatchEvent(e);
    });
    expect(screen.queryByTitle("CPU")).toBeNull();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
  });
});

describe("ExtensionLinks", () => {
  it("lists the links for this cluster and namespace, each in a new tab", () => {
    useAppStore.setState({ currentContext: "prod-us", currentNamespace: "shop" });
    state.ext = {
      path: "", found: true,
      links: [
        { label: "Argo CD", url: "https://argocd.example.com/applications?cluster={context}", icon: "git" },
        { label: "Logs", url: "https://grafana.example.com/d/logs?var-ns={namespace}", icon: "logs", when: { namespaces: ["shop"] } },
        { label: "Staging", url: "https://staging.example.com", when: { contexts: ["staging-*"] } },
      ],
    };
    render(<ExtensionLinks narrow={false} />, { wrapper: wrap() });
    expect(screen.getByText("Links")).toBeInTheDocument();
    const argo = screen.getByRole("link", { name: /Argo CD/ });
    expect(argo).toHaveAttribute("href", "https://argocd.example.com/applications?cluster=prod-us");
    expect(argo).toHaveAttribute("target", "_blank");
    expect(argo).toHaveAttribute("rel", "noopener noreferrer");
    expect(argo).toHaveTextContent("(opens in a new tab)");
    expect(screen.getByRole("link", { name: /Logs/ })).toHaveAttribute("href", "https://grafana.example.com/d/logs?var-ns=shop");
    expect(screen.queryByRole("link", { name: /Staging/ })).toBeNull();
  });

  it("names its icons for a screen reader when the sidebar is narrow", () => {
    state.ext = { path: "", found: true, links: [{ label: "Argo CD", url: "https://argocd.example.com" }] };
    render(<ExtensionLinks narrow />, { wrapper: wrap() });
    expect(screen.getByRole("link", { name: "Argo CD, (opens in a new tab)" })).toBeInTheDocument();
    expect(screen.queryByText("Links")).toBeNull();
  });

  it("is nothing without links", () => {
    const { container } = render(<ExtensionLinks narrow={false} />, { wrapper: wrap() });
    expect(container).toBeEmptyDOMElement();
  });
});

describe("useExtensionHotkeys", () => {
  const press = (init: KeyboardEventInit, target: EventTarget = document.body) => {
    const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    act(() => { target.dispatchEvent(e); });
    return e;
  };

  function useHarness() {
    useExtensionHotkeys();
    return useLocation();
  }

  it("goes where a hotkey's command says", () => {
    useAppStore.setState({ currentContext: "prod-us" });
    state.ext = {
      path: "", found: true, aliases: { dp: "deployments" },
      hotkeys: {
        "Shift-1": { command: ":dp" },
        "Shift-2": { command: ":po kube-system" },
        "Shift-3": { command: ":xray deploy" },
        "Shift-4": { command: ":svc", when: { contexts: ["staging"] } },
        "Shift-5": { command: ":helm" },
        "Shift-6": { command: ":ns shop" },
        "N": { command: ":no" },
      },
    };
    const { result } = renderHook(useHarness, { wrapper: wrap("/") });
    expect(press({ key: "!", code: "Digit1", shiftKey: true }).defaultPrevented).toBe(true);
    expect(result.current.pathname).toBe("/resources/deployments");
    press({ key: "@", code: "Digit2", shiftKey: true });
    expect(result.current.pathname + result.current.search).toBe("/resources/pods?ns=kube-system");
    // A page of the palette's, as the palette opens it.
    press({ key: "%", code: "Digit5", shiftKey: true });
    expect(result.current.pathname + result.current.search).toBe("/apps?tab=helm");
    // :ns NAME switches namespace and stays on the page.
    press({ key: "^", code: "Digit6", shiftKey: true });
    expect(useAppStore.getState().currentNamespace).toBe("shop");
    expect(result.current.pathname).toBe("/apps");
    // One the palette runs itself: it opens with the command typed in.
    press({ key: "#", code: "Digit3", shiftKey: true });
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
    // Its when: says staging.
    expect(press({ key: "$", code: "Digit4", shiftKey: true }).defaultPrevented).toBe(false);
    // n is KubeGlass's namespace picker.
    expect(press({ key: "n", code: "KeyN" }).defaultPrevented).toBe(false);
  });

  it("leaves the Clusters page's own keys to it, as Settings says", () => {
    state.ext = { path: "", found: true, hotkeys: { "P": { command: ":deploy" } } };
    const { result } = renderHook(useHarness, { wrapper: wrap("/clusters") });
    // P pins a cluster there, with a row picked or not.
    expect(press({ key: "p", code: "KeyP" }).defaultPrevented).toBe(false);
    expect(result.current.pathname).toBe("/clusters");
  });

  it("runs a Clusters page key on the hub's other tabs and elsewhere", () => {
    state.ext = { path: "", found: true, hotkeys: { "P": { command: ":deploy" } } };
    const compare = renderHook(useHarness, { wrapper: wrap("/clusters?tab=compare") });
    expect(press({ key: "p", code: "KeyP" }).defaultPrevented).toBe(true);
    expect(compare.result.current.pathname).toBe("/resources/deployments");
    compare.unmount();
    const home = renderHook(useHarness, { wrapper: wrap("/") });
    press({ key: "p", code: "KeyP" });
    expect(home.result.current.pathname).toBe("/resources/deployments");
  });

  it("leaves keys typed in a field, and keys something else took", () => {
    state.ext = { path: "", found: true, hotkeys: { "Shift-1": { command: ":deploy" } } };
    const { result } = renderHook(useHarness, { wrapper: wrap("/") });
    const input = document.createElement("input");
    document.body.append(input);
    press({ key: "!", code: "Digit1", shiftKey: true }, input);
    expect(result.current.pathname).toBe("/");
    input.remove();
    const taken = (e: KeyboardEvent) => e.preventDefault();
    document.addEventListener("keydown", taken);
    press({ key: "!", code: "Digit1", shiftKey: true });
    document.removeEventListener("keydown", taken);
    expect(result.current.pathname).toBe("/");
  });
});
