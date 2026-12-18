// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApplyResponse } from "@/lib/apply";
import { useAppStore } from "@/stores/appStore";

// A textarea in Monaco's box stands in for Monaco.
vi.mock("@/components/editor/lazyMonaco", () => ({
  MonacoEditor: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <div className="monaco-editor">
      <textarea aria-label="editor" value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  ),
  DiffEditor: ({ original, modified }: { original: string; modified: string }) => <pre data-testid="diff">{`${original}|${modified}`}</pre>,
}));

const { applyManifest, fetchManifest } = vi.hoisted(() => ({ applyManifest: vi.fn(), fetchManifest: vi.fn() }));
vi.mock("@/lib/apply", () => ({ applyManifest, fetchManifest }));
const { toast } = vi.hoisted(() => ({ toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn(), apiError: vi.fn(), info: vi.fn() } }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));
vi.mock("@/hooks/kube-query/resource-hooks", async (orig) => ({
  ...(await orig<object>()),
  useNamespaces: () => ({ data: ["default", "shop"] }),
}));

import { CreateResourceDialog } from "../CreateResourceDialog";

const editor = () => screen.getByLabelText<HTMLTextAreaElement>("editor");

function renderDialog(template?: string) {
  const onClose = vi.fn();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="/" element={<CreateResourceDialog open onClose={onClose} initialTemplateKey={template} />} />
          <Route path="/resources/*" element={<div>object page</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { onClose, unmount };
}

/** The dialog in a host that closes it, as the app's does. */
function renderClosing(template?: string) {
  function Host() {
    const [open, setOpen] = useState(true);
    return <CreateResourceDialog open={open} onClose={() => setOpen(false)} initialTemplateKey={template} />;
  }
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><MemoryRouter><Host /></MemoryRouter></QueryClientProvider>);
}

const typed = "kind: ConfigMap\nmetadata:\n  name: mine\n";
/** The last toast that offered the typed text. */
const offered = () => {
  const [message, options] = toast.warning.mock.calls.at(-1) as [string, { duration?: number; closeButton?: boolean; action: { label: string; onClick: () => void } }];
  return { message, options };
};

// getByRole is slow over the template list's many options; the panel is found by its label.
const objects = () => within(screen.getByLabelText("Objects"));

describe("CreateResourceDialog", () => {
  beforeEach(() => {
    useAppStore.setState({ currentNamespace: "shop", currentContext: "dev", isSwitchingContext: false, switchingContextName: "" } as never);
    applyManifest.mockReset();
    fetchManifest.mockReset();
    for (const f of Object.values(toast)) f.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  // Back (Cmd+[, Alt+Left) switched the tab's cluster with it open, and Apply then went to that cluster.
  it("closes when the tab switches cluster, and offers to copy what was typed until dismissed", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    renderClosing("configmap");
    fireEvent.change(editor(), { target: { value: typed } });
    act(() => { useAppStore.setState({ currentContext: "staging" }); });
    expect(screen.queryByLabelText("editor")).toBeNull();
    expect(toast.warning).toHaveBeenCalledTimes(1);
    const { message, options } = offered();
    expect(message).toBe("Create or apply closed because the tab moved to staging. Copy what you typed to keep it.");
    // The normal 3 to 8 seconds went before anyone could copy.
    expect(options).toMatchObject({ duration: Infinity, closeButton: true });
    expect(options.action.label).toBe("Copy");
    await act(async () => { options.action.onClick(); });
    expect(writeText).toHaveBeenCalledWith(typed);
    expect(toast.success).toHaveBeenCalledWith("Copied");
  });

  it("says when the copy fails, and offers the text again", async () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn(() => Promise.reject(new Error("denied"))) } });
    renderClosing("configmap");
    fireEvent.change(editor(), { target: { value: typed } });
    act(() => { useAppStore.setState({ currentContext: "staging" }); });
    await act(async () => { offered().options.action.onClick(); });
    expect(toast.error).toHaveBeenCalledWith("Couldn't copy to the clipboard");
    expect(toast.warning).toHaveBeenCalledTimes(2);
  });

  it("says the copy failed where the browser has no clipboard", async () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
    renderClosing("configmap");
    fireEvent.change(editor(), { target: { value: typed } });
    act(() => { useAppStore.setState({ currentContext: "staging" }); });
    await act(async () => { offered().options.action.onClick(); });
    expect(toast.error).toHaveBeenCalledWith("Couldn't copy to the clipboard");
  });

  // A list page's Create goes with its page, which is keyed by cluster, as the switch starts.
  it("offers to copy what was typed when its page goes for a switch", () => {
    const { unmount } = renderDialog("configmap");
    fireEvent.change(editor(), { target: { value: typed } });
    act(() => { useAppStore.setState({ isSwitchingContext: true, switchingContextName: "staging" }); });
    unmount();
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(offered().message).toBe("Create or apply closed because the tab moved to staging. Copy what you typed to keep it.");
  });

  // Back moves the address to the other cluster first, and the page goes before the switch starts.
  it("offers to copy what was typed when its page goes as the address moves to another cluster", () => {
    const { unmount } = renderDialog("configmap");
    fireEvent.change(editor(), { target: { value: typed } });
    window.history.replaceState(null, "", "/resources/configmaps?ctx=staging");
    unmount();
    window.history.replaceState(null, "", "/");
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(offered().message).toBe("Create or apply closed because the tab moved to staging. Copy what you typed to keep it.");
  });

  it("closes without a word when nothing was typed, or on the same cluster", () => {
    renderClosing("configmap");
    act(() => { useAppStore.setState({ currentContext: "staging" }); });
    expect(screen.queryByLabelText("editor")).toBeNull();
    const { unmount } = renderDialog("configmap");
    fireEvent.change(editor(), { target: { value: typed } });
    unmount();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("starts from the kind it was opened for, in the current namespace", () => {
    renderDialog("deployment");
    expect(screen.getByRole("combobox", { name: "Template" })).toHaveValue("deployments");
    expect(editor().value).toContain("kind: Deployment");
    expect(editor().value).not.toContain("namespace:");
    expect(screen.getByRole("combobox", { name: /Namespace/ })).toHaveValue("shop");
    expect(objects().getByText("in shop (from the namespace field) · line 1")).toBeInTheDocument();
  });

  // It left out that a name starts and ends with a letter or digit, which "-shop" breaks.
  it("says why a namespace can't be one, as every form does", () => {
    renderDialog("configmap");
    const field = screen.getByRole("combobox", { name: /Namespace/ });
    fireEvent.change(field, { target: { value: "-shop" } });
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription("A namespace name has only lowercase letters, digits and hyphens, at most 63 characters, and starts and ends with a letter or digit.");
  });

  // The palette's dialog stays mounted and opens again: each opening takes its template.
  it("takes the template asked for each time it opens", () => {
    function Harness() {
      const [state, setState] = useState<{ open: boolean; template?: string }>({ open: false });
      return (
        <>
          <button type="button" onClick={() => setState({ open: true, template: "service" })}>service</button>
          <button type="button" onClick={() => setState({ open: true, template: "configmap" })}>configmap</button>
          <CreateResourceDialog open={state.open} onClose={() => setState({ open: false })} initialTemplateKey={state.template} />
        </>
      );
    }
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><Harness /></MemoryRouter></QueryClientProvider>);
    fireEvent.click(screen.getByRole("button", { name: "service" }));
    expect(editor().value).toContain("kind: Service");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "configmap" }));
    expect(editor().value).toContain("kind: ConfigMap");
  });

  it("has a template for custom kinds too", () => {
    renderDialog("customresourcedefinitions");
    expect(editor().value).toBe("apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata:\n  name: my-custom-resource-definition\nspec: {}\n");
  });

  const dryRun: ApplyResponse = {
    dryRun: true,
    failed: 1,
    results: [
      { document: 0, line: 1, apiVersion: "apps/v1", kind: "Deployment", name: "web", namespace: "shop", action: "configured", before: { spec: { replicas: 2 } }, after: { spec: { replicas: 3 } } },
      { document: 1, line: 7, apiVersion: "v1", kind: "Service", name: "web", namespace: "shop", namespaceDefaulted: true, action: "error", reason: "Invalid", message: 'Service "web" is invalid: spec.ports: Required value' },
    ],
  };

  it("validates with a dry run and shows each object's result", async () => {
    applyManifest.mockResolvedValue(dryRun);
    renderDialog("deployment");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Validate" })); });

    expect(applyManifest).toHaveBeenCalledWith(editor().value, { namespace: "shop", dryRun: true, force: false });
    expect(objects().getByText("Would change")).toBeInTheDocument();
    expect(objects().getByText('Service "web" is invalid: spec.ports: Required value')).toBeInTheDocument();
    expect(objects().getByText("The API server refuses 1 object. Nothing was saved.")).toBeInTheDocument();

    // An edit makes the results stale.
    fireEvent.change(editor(), { target: { value: `${editor().value}# edited\n` } });
    expect(objects().queryByText("Would change")).toBeNull();
  });

  it("shows what a dry run would change in an object that exists", async () => {
    applyManifest.mockResolvedValue(dryRun);
    renderDialog("deployment");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Validate" })); });
    fireEvent.click(objects().getByRole("button", { name: "What changes" }));
    expect(screen.getByTestId("diff").textContent).toBe("spec:\n  replicas: 2\n|spec:\n  replicas: 3\n");
    fireEvent.click(screen.getByRole("button", { name: "Back to the YAML" }));
    expect(screen.queryByTestId("diff")).toBeNull();
  });

  it("applies, then offers to open what it created", async () => {
    applyManifest.mockResolvedValue({ dryRun: false, failed: 0, results: [{ document: 0, line: 1, apiVersion: "v1", kind: "ConfigMap", name: "my-config", namespace: "shop", action: "created" }] });
    const { onClose } = renderDialog("configmap");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Apply" })); });
    expect(applyManifest).toHaveBeenCalledWith(expect.stringContaining("kind: ConfigMap"), { namespace: "shop", dryRun: false, force: false });
    expect(objects().getByText("Applied 1 object.")).toBeInTheDocument();
    fireEvent.click(objects().getByRole("button", { name: "Open" }));
    expect(onClose).toHaveBeenCalled();
    expect(screen.getByText("object page")).toBeInTheDocument();
  });

  it("offers to take over fields another manager owns", async () => {
    applyManifest.mockResolvedValue({ dryRun: false, failed: 1, results: [{ document: 0, line: 1, kind: "Deployment", name: "web", namespace: "shop", action: "error", reason: "Conflict", conflict: true, message: 'Apply failed with 1 conflict: conflict with "helm": .spec.replicas' }] });
    renderDialog("deployment");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Apply" })); });
    await act(async () => { fireEvent.click(objects().getByRole("button", { name: "Apply and take over the fields" })); });
    expect(applyManifest).toHaveBeenLastCalledWith(expect.any(String), { namespace: "shop", dryRun: false, force: true });
  });

  it("on production, asks before taking over the fields too", async () => {
    useAppStore.setState({ currentContext: "shop-prod", clusterMarks: { "shop-prod": { production: true } } } as never);
    applyManifest.mockResolvedValue({ dryRun: false, failed: 1, results: [{ document: 0, line: 1, kind: "Deployment", name: "web", namespace: "shop", action: "error", reason: "Conflict", conflict: true, message: 'Apply failed with 1 conflict: conflict with "helm": .spec.replicas' }] });
    renderDialog("deployment");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await act(async () => { fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Apply" })); });
    expect(applyManifest).toHaveBeenCalledTimes(1);
    fireEvent.click(objects().getByRole("button", { name: "Apply and take over the fields" }));
    // Nothing is sent until the user says so.
    expect(applyManifest).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Apply" })); });
    expect(applyManifest).toHaveBeenLastCalledWith(expect.any(String), { namespace: "shop", dryRun: false, force: true });
    useAppStore.setState({ currentContext: "", clusterMarks: {} } as never);
  });

  it("loads files, appending to what was written, and dropped files", async () => {
    renderDialog("configmap");
    const file = new File(["apiVersion: v1\nkind: Secret\nmetadata:\n  name: s\n"], "secret.yaml", { type: "application/yaml" });
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => { fireEvent.change(input, { target: { files: [file] } }); });
    // The untouched template is replaced.
    expect(editor().value).toBe("apiVersion: v1\nkind: Secret\nmetadata:\n  name: s\n");
    expect(screen.getByText("Loaded secret.yaml.")).toBeInTheDocument();

    const dropped = new File(['{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"j"}}'], "cm.json");
    await act(async () => {
      fireEvent.drop(screen.getByRole("dialog"), { dataTransfer: { types: ["Files"], files: [dropped] } });
    });
    expect(editor().value).toBe('apiVersion: v1\nkind: Secret\nmetadata:\n  name: s\n---\n{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"j"}}\n');
    expect(objects().getAllByRole("listitem")).toHaveLength(2);
  });

  it("fetches a URL through the server and shows why it couldn't", async () => {
    fetchManifest.mockRejectedValueOnce(new Error("only HTTPS URLs can be fetched"));
    fetchManifest.mockResolvedValueOnce("apiVersion: v1\nkind: Namespace\nmetadata:\n  name: team\n");
    renderDialog("deployment");
    fireEvent.click(screen.getByRole("button", { name: "From URL" }));
    const url = screen.getByLabelText("Manifest URL");
    fireEvent.change(url, { target: { value: "http://example.com/a.yaml" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Fetch" })); });
    expect(screen.getByRole("alert")).toHaveTextContent("only HTTPS URLs can be fetched");

    fireEvent.change(url, { target: { value: "https://example.com/a.yaml" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Fetch" })); });
    expect(fetchManifest).toHaveBeenLastCalledWith("https://example.com/a.yaml");
    expect(editor().value).toContain("kind: Namespace");
    expect(objects().getByText("cluster-wide · line 1")).toBeInTheDocument();
  });

  it("asks before throwing away edits", () => {
    const { onClose } = renderDialog("deployment");
    fireEvent.change(editor(), { target: { value: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: mine\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(onClose).toHaveBeenCalled();
  });

  // It opened on Close until the editor loaded: Enter then dismissed it.
  it("opens on its first field, not on Close", () => {
    // jsdom lays nothing out; the focus trap counts only controls with boxes.
    const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    renderDialog("deployment");
    expect(screen.getByRole("combobox", { name: "Template" })).toHaveFocus();
    rects.mockRestore();
  });

  // Esc in the editor closes Monaco's widgets or moves on to the next control;
  // asking to discard from there threw away the Tab presses' work.
  it("never asks to discard on an Esc in the editor, and still does outside it", () => {
    const { onClose } = renderDialog("deployment");
    fireEvent.change(editor(), { target: { value: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: mine\n" } });
    fireEvent.keyDown(editor(), { key: "Escape" });
    expect(screen.queryByText("Discard this YAML?")).toBeNull();
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), { key: "Escape" });
    expect(screen.getByRole("button", { name: "Discard" })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});
