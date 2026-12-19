// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { KubectlCommandBar } from "../KubectlCommandBar";

// The popover focuses its search box in the next frame.
const frame = () => act(async () => { await new Promise((r) => requestAnimationFrame(() => r(undefined))); });

async function openBar() {
  render(<KubectlCommandBar kind="deployment" name="api" namespace="shop" />);
  fireEvent.click(screen.getByRole("button", { name: /kubectl/ }));
  await frame();
  return screen.getByRole("combobox", { name: "Search commands…" });
}

describe("KubectlCommandBar", () => {
  // Every row stopped every key, so Esc on a command left the popover open.
  it("closes on Esc from a command and gives the focus back to its button, not to the page", async () => {
    const pageKeys = vi.fn();
    window.addEventListener("keydown", pageKeys);
    const user = userEvent.setup();
    const search = await openBar();
    expect(search).toHaveFocus();
    await user.tab();
    expect(document.activeElement).toHaveAttribute("role", "option");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("button", { name: /kubectl/ })).toHaveFocus();
    expect(pageKeys).not.toHaveBeenCalledWith(expect.objectContaining({ key: "Escape" }));
    window.removeEventListener("keydown", pageKeys);
  });

  it("is one Tab stop for its commands, which the arrows move through", async () => {
    const user = userEvent.setup();
    const copied = vi.spyOn(navigator.clipboard, "writeText");
    await openBar();
    const options = screen.getAllByRole("option");
    expect(options.filter((o) => o.tabIndex === 0)).toHaveLength(1);
    // Nothing in a row takes a Tab stop of its own.
    for (const o of options) expect(o.querySelector("button, a, input")).toBeNull();
    await user.tab();
    const first = document.activeElement;
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).not.toBe(first);
    expect(document.activeElement).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Enter}");
    expect(copied).toHaveBeenCalledWith(expect.stringContaining("kubectl"));
  });

  it("moves through the commands from the search box, which names the highlighted one", async () => {
    const search = await openBar();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    const id = search.getAttribute("aria-activedescendant");
    expect(id).toBeTruthy();
    expect(document.getElementById(id!)).toHaveAttribute("aria-selected", "true");
    expect(search).toHaveFocus();
  });
});

/** The commands the bar offers for an object, as their rows show them. */
async function commandsFor(props: Parameters<typeof KubectlCommandBar>[0]) {
  const view = render(<KubectlCommandBar {...props} />);
  fireEvent.click(screen.getByRole("button", { name: /kubectl/ }));
  await frame();
  const rows = screen.getAllByRole("option").map((o) => o.textContent ?? "");
  view.unmount();
  return rows;
}
const offers = (rows: string[], command: string) => expect(rows.some((r) => r.includes(command))).toBe(true);

// Copied commands that failed or hit another object.
describe("KubectlCommandBar's commands", () => {
  const certificate = { id: "certificates.cert-manager.io", kind: "Certificate", group: "cert-manager.io", builtin: false, namespaced: true };

  it("names a custom resource by resource.group, in every command, and never customresource", async () => {
    const rows = await commandsFor({ kind: "customresource", kindDef: certificate, name: "api-gateway", namespace: "production" });
    offers(rows, "kubectl get certificates.cert-manager.io 'api-gateway' -n 'production'");
    offers(rows, "kubectl describe certificates.cert-manager.io 'api-gateway' -n 'production'");
    offers(rows, "kubectl label certificates.cert-manager.io 'api-gateway' -n 'production' key=value");
    offers(rows, "kubectl annotate certificates.cert-manager.io 'api-gateway' -n 'production' key=value");
    offers(rows, "kubectl delete certificates.cert-manager.io 'api-gateway' -n 'production' --force --grace-period=0");
    expect(rows.join("\n")).not.toContain("customresource");
  });

  it("gives a cluster-scoped custom resource no namespace flag", async () => {
    const rows = await commandsFor({ kind: "customresource", kindDef: { ...certificate, id: "clusterissuers.cert-manager.io", kind: "ClusterIssuer", namespaced: false }, name: "letsencrypt" });
    offers(rows, "kubectl describe clusterissuers.cert-manager.io 'letsencrypt'");
    expect(rows.join("\n")).not.toMatch(/--all-namespaces| -n /);
  });

  it("forwards a port to the Service, and quotes its name in every command", async () => {
    const rows = await commandsFor({ kind: "service", name: "web", namespace: "shop" });
    offers(rows, "kubectl port-forward 'svc/web' 8080:80 -n 'shop'");
    offers(rows, "kubectl get endpoints 'web' -n 'shop'");
    offers(rows, "kubectl label service 'web' -n 'shop' key=value");
  });

  it("gives a Knative Service none of a core Service's commands", async () => {
    const knative = { id: "services.serving.knative.dev", kind: "Service", group: "serving.knative.dev", builtin: false, namespaced: true };
    const rows = await commandsFor({ kind: "customresource", kindDef: knative, name: "hello", namespace: "shop" });
    offers(rows, "kubectl get services.serving.knative.dev 'hello' -n 'shop'");
    expect(rows.join("\n")).not.toMatch(/port-forward|endpoints/);
  });

  // KubeGlass's cluster isn't kubectl's current context, so a command without --context ran on another cluster.
  it("names the page's cluster in every command, before the words exec passes on", async () => {
    const rows = await commandsFor({ kind: "pod", name: "web-1", namespace: "shop", context: "prod eu", capabilities: { isOpenShift: true } });
    offers(rows, "kubectl --context 'prod eu' delete pod 'web-1' -n 'shop'");
    offers(rows, "kubectl --context 'prod eu' exec -it 'web-1' -n 'shop'");
    for (const r of rows.filter((r) => r.includes("kubectl "))) expect(r).toContain("kubectl --context 'prod eu' ");
  });

  it("uses -n for a namespace named all, never --all-namespaces with a name", async () => {
    const rows = await commandsFor({ kind: "pod", name: "web-1", namespace: "all" });
    offers(rows, "kubectl describe pod 'web-1' -n 'all'");
    offers(rows, "kubectl logs 'web-1' -n 'all' --previous");
    expect(rows.join("\n")).not.toContain("--all-namespaces");
  });

  it("quotes a Deployment's name and namespace in its rollout commands", async () => {
    const rows = await commandsFor({ kind: "deployment", name: "api", namespace: "shop" });
    offers(rows, "kubectl rollout status deployment 'api' -n 'shop'");
    offers(rows, "kubectl rollout history deployment 'api' -n 'shop'");
    offers(rows, "kubectl rollout undo deployment 'api' -n 'shop'");
  });

  it("backs up a Namespace page's namespace with Velero, and says a Deployment's backs up the whole namespace", async () => {
    const onNamespace = await commandsFor({ kind: "namespace", name: "shop", namespace: "", capabilities: { hasVelero: true } });
    offers(onNamespace, "velero backup create 'shop-backup' --include-namespaces 'shop'");
    const onDeployment = await commandsFor({ kind: "deployment", name: "api", namespace: "shop", capabilities: { hasVelero: true } });
    offers(onDeployment, "velero backup create 'api-backup' --include-namespaces 'shop'");
    offers(onDeployment, "Back up the whole namespace with Velero");
  });

  // oc rollout latest was offered for a Deployment, which oc rolls out only as a DeploymentConfig.
  it("offers oc rollout latest for a DeploymentConfig on OpenShift, not for a Deployment", async () => {
    const dc = { id: "deploymentconfigs.apps.openshift.io", kind: "DeploymentConfig", group: "apps.openshift.io", builtin: false, namespaced: true };
    const onDc = await commandsFor({ kind: "customresource", kindDef: dc, name: "api", namespace: "shop", capabilities: { isOpenShift: true } });
    offers(onDc, "oc rollout latest deploymentconfigs.apps.openshift.io 'api' -n 'shop'");
    const onDeployment = await commandsFor({ kind: "deployment", name: "api", namespace: "shop", capabilities: { isOpenShift: true } });
    expect(onDeployment.join("\n")).not.toMatch(/oc rollout latest/);
  });
});

// Below the name, where the header's actions go on a page under 1024 px, the
// button can be anywhere in the line: the popover, which ended at the
// button's end, ran past the page's left edge, so the button was hidden there.
describe("KubectlCommandBar's popover in the page", () => {
  /** Where things are, left to right: the page that scrolls (and how much of it shows), the button and the window. */
  const at = { page: { left: 0, width: 0, shown: 0 }, button: { left: 0, right: 0 }, screen: 1440 };
  const box = (left: number, right: number) => ({ x: left, y: 0, left, right, top: 0, bottom: 24, width: right - left, height: 24, toJSON: () => ({}) }) as DOMRect;

  afterEach(() => {
    vi.restoreAllMocks();
    delete (document.documentElement as { clientWidth?: number }).clientWidth;
  });

  /** Opens the bar in a page that scrolls, so it clips what runs past its sides, as KubeGlass's main does. */
  async function openIn(where: typeof at) {
    Object.assign(at, where);
    Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, get: () => at.screen });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.id === "page") return box(at.page.left, at.page.left + at.page.width);
      if (this.querySelector(":scope > button[aria-expanded]")) return box(at.button.left, at.button.right);
      return box(0, 0);
    });
    const ui = () => (
      <div id="page" style={{ overflowX: "auto", overflowY: "auto" }}>
        <KubectlCommandBar kind="deployment" name="api" namespace="shop" />
      </div>
    );
    const view = render(ui());
    // Its scrollbar is the part of its box it doesn't show.
    Object.defineProperty(document.getElementById("page"), "clientWidth", { configurable: true, get: () => at.page.shown });
    fireEvent.click(screen.getByRole("button", { name: /kubectl/ }));
    await frame();
    const popover = screen.getByRole("dialog", { name: "kubectl commands" });
    /** Where the popover is on the screen, from its place in the button's box. */
    const shown = () => {
      const left = at.button.left + Number.parseFloat(popover.style.left);
      const width = Number.parseFloat(popover.style.width);
      return { left, right: left + width, width };
    };
    return { view, ui, popover, shown };
  }

  it("ends where its button ends, as at the end of a wide page's header", async () => {
    const { shown } = await openIn({ page: { left: 224, width: 1216, shown: 1210 }, button: { left: 1300, right: 1380 }, screen: 1440 });
    expect(shown()).toEqual({ left: 860, right: 1380, width: 520 });
  });

  it("moves right to start in the page when its button is near the page's left edge", async () => {
    // 1280 px on Linux: the page is 1018 px, from the sidebar's edge at 224 px.
    const { shown, popover } = await openIn({ page: { left: 224, width: 1056, shown: 1050 }, button: { left: 240, right: 320 }, screen: 1280 });
    expect(shown()).toEqual({ left: 232, right: 752, width: 520 });
    expect(popover).toBeVisible();
  });

  it("stays clear of the page's scrollbar when its button is near the page's right edge", async () => {
    // The page's box ends at 1024, but its last 6 px are its scrollbar.
    const { shown } = await openIn({ page: { left: 224, width: 800, shown: 794 }, button: { left: 940, right: 1012 }, screen: 1024 });
    expect(shown()).toEqual({ left: 490, right: 1010, width: 520 });
  });

  it("is as wide as the page leaves it, in a pane or on a phone", async () => {
    const { shown } = await openIn({ page: { left: 0, width: 360, shown: 360 }, button: { left: 200, right: 280 }, screen: 393 });
    expect(shown()).toEqual({ left: 8, right: 352, width: 344 });
  });

  it("is placed again when the window resizes", async () => {
    const { shown } = await openIn({ page: { left: 224, width: 1216, shown: 1216 }, button: { left: 1300, right: 1380 }, screen: 1440 });
    at.page = { left: 0, width: 393, shown: 393 };
    at.button = { left: 20, right: 100 };
    at.screen = 393;
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(shown()).toEqual({ left: 8, right: 385, width: 377 });
  });

  // Actions that load before it in the line move its button without a resize.
  it("is placed again when the page around it renders with its button moved", async () => {
    const { shown, view, ui } = await openIn({ page: { left: 224, width: 1056, shown: 1050 }, button: { left: 900, right: 980 }, screen: 1280 });
    expect(shown()).toEqual({ left: 460, right: 980, width: 520 });
    at.button = { left: 240, right: 320 };
    view.rerender(ui());
    expect(shown()).toEqual({ left: 232, right: 752, width: 520 });
  });
});
