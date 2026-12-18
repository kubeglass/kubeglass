// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";

const api = vi.hoisted(() => ({ post: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof ApiModule>()), apiClient: { post: api.post } }));
vi.mock("@/components/notifications/Toast", async (orig) => ({ ...(await orig<object>()), kubeToast: { success: api.toast, error: vi.fn() } }));

import type { KubeObject } from "@/kinds/types";
import { HEADLAMP_PROJECT_LABEL, PROJECT_LABEL, type ProjectApplyRequest, type ProjectResult } from "@/lib/projects";
import { useAppStore } from "@/stores/appStore";
import type { PermissionCheck } from "@/types";

import { ProjectDialog } from "../ProjectDialog";

const ns = (name: string, labels: Record<string, string> = {}) => ({ metadata: { name, labels } }) as KubeObject;
const NAMESPACES = [ns("shop-web"), ns("shop-api", { [HEADLAMP_PROJECT_LABEL]: "storefront" }), ns("kube-system"), ns("legacy", { [PROJECT_LABEL]: "shop" })];

/**
 * The server's answer: every change works, except one named in `fail`.
 * can-i allows labeling the namespaces in labels ("*" for all), and
 * creating none.
 */
function answer(fail?: string, labels: string[] = ["*"]) {
  api.post.mockImplementation(async (path: string, body: unknown) => {
    if (path === "/api/v1/authz/can-i") {
      const results = (body as { checks: PermissionCheck[] }).checks.map((c) => {
        const allowed = c.verb === "patch" && (labels.includes("*") || (!!c.namespace && labels.includes(c.namespace)));
        return { ...c, allowed, ...(allowed ? {} : { requiredBinding: `patch namespaces in ${c.namespace || "the cluster"}` }) };
      });
      return { data: { user: "u", results } };
    }
    const req = body as ProjectApplyRequest;
    const results: ProjectResult[] = [
      ...(req.create ?? []).map((n): ProjectResult => ({ namespace: n, change: "create", action: "create", after: { [PROJECT_LABEL]: req.project } })),
      ...(req.add ?? []).map((n): ProjectResult => (n === fail
        ? { namespace: n, change: "add", action: "error", reason: "Forbidden", message: `cannot patch namespace ${n}` }
        : { namespace: n, change: "add", action: "label", before: {}, after: { [PROJECT_LABEL]: req.project }, ...(n === "shop-api" ? { fromProject: "storefront" } : {}) })),
      ...(req.remove ?? []).map((n): ProjectResult => ({ namespace: n, change: "remove", action: "unlabel", before: { [PROJECT_LABEL]: req.project }, after: {} })),
    ];
    return { data: { dryRun: path.includes("dryRun=true"), project: req.project, results, failed: results.filter((r) => r.action === "error").length } };
  });
}

function renderDialog(props: Partial<Parameters<typeof ProjectDialog>[0]> = {}, client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })) {
  const onDone = vi.fn();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  render(<ProjectDialog namespaces={NAMESPACES} projects={[]} onClose={vi.fn()} onDone={onDone} {...props} />, { wrapper });
  return { onDone };
}

beforeEach(() => {
  useAppStore.setState({ currentContext: "dev", allowedNamespacesByContext: { dev: ["legacy"] }, clusterMarks: {} });
});
afterEach(() => {
  api.post.mockReset();
  api.toast.mockReset();
});

/** The project calls, without the permission checks. */
const applied = () => api.post.mock.calls.filter(([path]) => path !== "/api/v1/authz/can-i");
/** The namespaces can-i was asked about one by one. */
const askedAbout = () => api.post.mock.calls.filter(([path]) => path === "/api/v1/authz/can-i").flatMap(([, body]) => (body as { checks: PermissionCheck[] }).checks.filter((c) => c.namespace).map((c) => c.namespace));
/** Clicks the button once it may be used: Review waits for the answers about what changed. */
async function clickWhenReady(name: string) {
  await waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled());
  await userEvent.click(screen.getByRole("button", { name }));
}

describe("ProjectDialog", () => {
  it("checks with a dry run, then labels the namespaces and creates the new one", async () => {
    answer();
    const { onDone } = renderDialog();
    const dialog = screen.getByRole("dialog", { name: "New project" });
    await userEvent.type(within(dialog).getByLabelText("Name"), "shop");
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /shop-web/ }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /shop-api/ }));
    expect(within(dialog).getByRole("checkbox", { name: /shop-api/ }).closest("li")).toHaveTextContent("in storefront (Headlamp)");
    await userEvent.type(within(dialog).getByLabelText("New namespace"), "shop-db");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    await clickWhenReady("Review changes");

    await screen.findByText(/would make every one/);
    expect(api.post).toHaveBeenCalledWith("/api/v1/projects/apply?dryRun=true", { project: "shop", add: ["shop-api", "shop-web"], create: ["shop-db"] });
    const changes = screen.getByRole("list", { name: "Changes" });
    expect(within(changes).getByText(/Create namespace shop-db/)).toBeInTheDocument();
    expect(within(changes).getByText(/Move shop-api from storefront/)).toBeInTheDocument();
    expect(within(changes).getAllByText(/kubeglass.io\/project: – → shop/)).toHaveLength(2);

    await userEvent.click(screen.getByRole("button", { name: "Create project" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("shop"));
    expect(api.post).toHaveBeenLastCalledWith("/api/v1/projects/apply", { project: "shop", add: ["shop-api", "shop-web"], create: ["shop-db"] });
    // A user who may list namespaces finds the new one without it.
    expect(useAppStore.getState().allowedNamespacesByContext.dev).toEqual(["legacy"]);
    expect(api.toast).toHaveBeenCalledWith("Project shop created", undefined, undefined);
  });

  // Esc closed it while the change ran, and a partial failure went with it.
  it("stays open while it makes the change", async () => {
    answer();
    const real = api.post.getMockImplementation()!;
    let release!: () => void;
    api.post.mockImplementation((path: string, body: unknown) => (path === "/api/v1/projects/apply" ? new Promise((r) => { release = () => r(real(path, body)); }) : real(path, body)));
    const onClose = vi.fn();
    renderDialog({ onClose });
    await userEvent.type(screen.getByLabelText("Name"), "shop");
    await userEvent.click(screen.getByRole("checkbox", { name: /shop-web/ }));
    await clickWhenReady("Review changes");
    await screen.findByText(/would make every one/);
    await userEvent.click(screen.getByRole("button", { name: "Create project" }));
    await waitFor(() => expect(applied().at(-1)?.[0]).toBe("/api/v1/projects/apply"));
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "Close dialog" })).toBeDisabled();
    await act(async () => { release(); await Promise.resolve(); });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("leaves the form as it is when the name loses focus, so a click on a namespace lands", async () => {
    renderDialog();
    await userEvent.type(screen.getByLabelText("Name"), "shop");
    await userEvent.click(screen.getByRole("checkbox", { name: /shop-web/ }));
    expect(screen.getByRole("checkbox", { name: /shop-web/ })).toBeChecked();
    await userEvent.click(screen.getByRole("checkbox", { name: /shop-web/ }));
    expect(screen.queryByText("Pick a namespace, or add a new one.")).not.toBeInTheDocument();
  });

  it("asks for a name and a namespace before it checks anything", async () => {
    renderDialog();
    await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
    expect(screen.getByText("Give the project a name.")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Name"), "shop");
    await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
    expect(screen.getByText("Pick a namespace, or add a new one.")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("New namespace"), "Bad_Name");
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
    await userEvent.clear(screen.getByLabelText("New namespace"));
    await userEvent.type(screen.getByLabelText("New namespace"), "shop-web");
    expect(screen.getByText("That namespace exists; pick it in the list.")).toBeInTheDocument();
    expect(applied()).toEqual([]);
  });

  it("says which change would fail, and makes the others", async () => {
    answer("shop-web");
    const { onDone } = renderDialog();
    await userEvent.type(screen.getByLabelText("Name"), "shop");
    await userEvent.click(screen.getByRole("checkbox", { name: /shop-web/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /shop-api/ }));
    await clickWhenReady("Review changes");
    await screen.findByText(/1 would fail/);
    expect(screen.getByText(/Forbidden: cannot patch namespace shop-web/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Create project" }));
    await screen.findByText("Done, but 1 change failed.");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("takes every namespace out to remove a project", async () => {
    answer();
    const { onDone } = renderDialog({ project: { name: "shop", namespaces: ["legacy"], fromHeadlamp: [] } });
    expect(screen.getByRole("checkbox", { name: /legacy/ })).toBeChecked();
    await clickWhenReady("Remove project");
    await userEvent.click(screen.getByRole("button", { name: "Review removal" }));
    await screen.findByText(/Take legacy out of shop/);
    await userEvent.click(screen.getByRole("button", { name: "Remove project" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(undefined));
    expect(api.post).toHaveBeenLastCalledWith("/api/v1/projects/apply", { project: "shop", remove: ["legacy"] });
  });

  describe("a namespace the user may not label", () => {
    const LOCKED = [...NAMESPACES, ns("shop-old", { [PROJECT_LABEL]: "shop" })];
    const shop = { name: "shop", namespaces: ["legacy", "shop-old"], fromHeadlamp: [] };

    it("can't be picked or taken out, and says why where the keyboard reaches it", async () => {
      answer(undefined, ["legacy", "shop-web"]);
      renderDialog({ namespaces: LOCKED, project: shop });
      const old = await screen.findByRole("checkbox", { name: "shop-old", description: "Your user may not label this namespace, so it can't be added or taken out." });
      expect(old).toHaveAttribute("aria-disabled", "true");
      expect(old).toBeChecked();
      await userEvent.click(old);
      expect(old).toBeChecked();
      // Focusable, so the reason is read with it.
      old.focus();
      expect(old).toHaveFocus();
      // Not asked about until it is checked; the answer puts it back.
      expect(askedAbout()).not.toContain("kube-system");
      const system = screen.getByRole("checkbox", { name: "kube-system" });
      await userEvent.click(system);
      await waitFor(() => expect(system).toHaveAccessibleDescription("Your user may not label this namespace, so it can't be added or taken out."));
      expect(system).not.toBeChecked();
      // One it may label is taken out as before.
      await userEvent.click(screen.getByRole("checkbox", { name: /legacy/ }));
      await clickWhenReady("Review changes");
      await screen.findByText(/Take legacy out of shop/);
      expect(applied().at(-1)).toEqual(["/api/v1/projects/apply?dryRun=true", { project: "shop", remove: ["legacy"] }]);
    });

    it("keeps the project from being renamed or removed, and says why", async () => {
      answer(undefined, ["legacy", "shop-web"]);
      renderDialog({ namespaces: LOCKED, project: shop });
      const remove = await screen.findByRole("button", { name: "Permission denied: label namespaces" });
      expect(remove).toHaveAccessibleDescription(/Removing the project takes every namespace out of it, and your user may not label shop-old\./);
      // The binding for the namespace it names, not the first refused in the list (shop-api).
      expect(remove).toHaveAccessibleDescription(/patch namespaces in shop-old/);
      expect(remove).not.toHaveAccessibleDescription(/shop-api/);
      expect(within(remove).getByRole("button", { name: "Remove project" })).toHaveAttribute("aria-disabled", "true");
      const name = screen.getByLabelText("Name");
      expect(name).toHaveAttribute("readonly");
      expect(name).toHaveAccessibleDescription("Renaming relabels every namespace of the project, and your user may not label shop-old.");
      await userEvent.type(name, "-new");
      expect(name).toHaveValue("shop");
    });
  });

  describe("for a user who may not list namespaces", () => {
    it("changes only the namespaces listed, and neither renames nor removes the project", async () => {
      answer();
      const { onDone } = renderDialog({ scoped: true, project: { name: "shop", namespaces: ["legacy"], fromHeadlamp: [] } });
      expect(screen.getByRole("note")).toHaveTextContent("KubeGlass sees only the namespaces your user may read, so this changes only the namespaces listed here.");
      const name = screen.getByLabelText("Name");
      expect(name).toHaveAttribute("readonly");
      // It may have namespaces the user can't read: KubeGlass doesn't know that it does.
      expect(name).toHaveAccessibleDescription("The project may have namespaces your user can't read, and a rename would leave them under the old name.");
      const remove = screen.getByRole("button", { name: "Permission denied: list namespaces" });
      expect(remove).toHaveAccessibleDescription(/You don't have permission to list namespaces.*The project may have namespaces your user can't read, and removing it would leave them in the project\./s);
      // Taking out the last one it sees is a change to that namespace, not the project's removal.
      const legacy = screen.getByRole("checkbox", { name: /legacy/ });
      await waitFor(() => expect(legacy).not.toHaveAttribute("aria-disabled"));
      await userEvent.click(legacy);
      await clickWhenReady("Review changes");
      await screen.findByText(/Take legacy out of shop/);
      await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(onDone).toHaveBeenCalledWith(undefined));
      expect(api.toast).toHaveBeenCalledWith("Project shop saved", undefined, undefined);
      expect(api.toast).not.toHaveBeenCalledWith(expect.stringMatching(/removed/));
    });

    it("adds a namespace it creates to the cluster's allowed namespaces, and says so", async () => {
      answer();
      const { onDone } = renderDialog({ scoped: true });
      await userEvent.type(screen.getByLabelText("Name"), "shop");
      await userEvent.type(screen.getByLabelText("New namespace"), "shop-db");
      await userEvent.click(screen.getByRole("button", { name: "Add" }));
      await clickWhenReady("Review changes");
      // The project may have namespaces the user can't read: theirs join it, it isn't made.
      await userEvent.click(await screen.findByRole("button", { name: "Add to shop" }));
      await waitFor(() => expect(onDone).toHaveBeenCalledWith("shop"));
      expect(useAppStore.getState().allowedNamespacesByContext.dev).toEqual(["legacy", "shop-db"]);
      expect(api.toast).toHaveBeenCalledWith("Namespaces added to project shop", undefined, "shop-db is now under Settings › Clusters › Allowed namespaces, so KubeGlass reads it.");
    });

    it("from a project's page, adds namespaces to the project rather than making one, named as typed", async () => {
      answer();
      renderDialog({ scoped: true, initialName: "blog" });
      expect(screen.getByRole("dialog", { name: "Add namespaces to blog" })).toBeInTheDocument();
      await userEvent.clear(screen.getByLabelText("Name"));
      await userEvent.type(screen.getByLabelText("Name"), "shop");
      expect(screen.getByRole("dialog", { name: "Add namespaces to shop" })).toBeInTheDocument();
    });
  });

  it("says namespaces joined a project the user can see, not that it was made", async () => {
    answer();
    renderDialog({ projects: [{ name: "shop", namespaces: ["legacy"], fromHeadlamp: [] }] });
    await userEvent.type(screen.getByLabelText("Name"), "shop");
    expect(screen.getByRole("dialog", { name: "Add namespaces to shop" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: /shop-web/ }));
    await clickWhenReady("Review changes");
    await userEvent.click(await screen.findByRole("button", { name: "Add to shop" }));
    await waitFor(() => expect(api.toast).toHaveBeenCalledWith("Namespaces added to project shop", undefined, undefined));
  });

  describe("while the answers are on their way", () => {
    /** can-i answers when release() is called. */
    function held(labels: string[] = ["*"]) {
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      answer(undefined, labels);
      const answered = api.post.getMockImplementation()!;
      api.post.mockImplementation(async (path: string, body: unknown) => {
        if (path === "/api/v1/authz/can-i") await gate;
        return answered(path, body);
      });
      return () => release();
    }

    it("holds Remove project and the project's boxes until it knows whether the user may label its namespaces, and says why where the keyboard reaches it", async () => {
      const release = held();
      renderDialog({ project: { name: "shop", namespaces: ["legacy"], fromHeadlamp: [] } });
      expect(screen.getByLabelText("Name")).toHaveAccessibleDescription("Checking whether your user may label every namespace of the project…");
      // Held as the locked boxes are: in the tab order, saying what it waits for, doing nothing.
      const remove = screen.getByRole("button", { name: "Remove project", description: "Checking whether your user may label every namespace of the project…" });
      expect(remove).toHaveAttribute("aria-disabled", "true");
      expect(remove).toBeEnabled();
      remove.focus();
      expect(remove).toHaveFocus();
      await userEvent.click(remove);
      expect(screen.queryByRole("button", { name: "Review removal" })).toBeNull();
      const legacy = screen.getByRole("checkbox", { name: /legacy/, description: "Checking whether your user may label it…" });
      expect(legacy).toHaveAttribute("aria-disabled", "true");
      await userEvent.click(legacy);
      expect(legacy).toBeChecked();
      release();
      await waitFor(() => expect(screen.getByRole("button", { name: "Remove project" })).not.toHaveAttribute("aria-disabled"));
      expect(legacy).not.toHaveAttribute("aria-disabled");
    });

    it("keeps a name typed while it checks, and Review waits for the answers a rename needs", async () => {
      const release = held();
      renderDialog({ project: { name: "shop", namespaces: ["legacy"], fromHeadlamp: [] } });
      const name = screen.getByLabelText("Name");
      expect(name).not.toHaveAttribute("readonly");
      await userEvent.type(name, "-new");
      expect(name).toHaveValue("shop-new");
      expect(screen.getByRole("button", { name: "Review changes" })).toBeDisabled();
      expect(screen.getByRole("status")).toHaveTextContent("Review waits until KubeGlass knows whether your user may label legacy.");
      release();
      await waitFor(() => expect(screen.getByRole("button", { name: "Review changes" })).toBeEnabled());
      expect(name).toHaveValue("shop-new");
    });

    it("asks about another namespace when it is checked, says it is asking, and Review waits for the answer", async () => {
      const release = held();
      renderDialog();
      await userEvent.type(screen.getByLabelText("Name"), "shop");
      const web = screen.getByRole("checkbox", { name: /shop-web/ });
      await userEvent.click(web);
      expect(web).toBeChecked();
      expect(web).toHaveAccessibleDescription("Checking whether your user may label it…");
      expect(screen.getByRole("button", { name: "Review changes" })).toBeDisabled();
      expect(screen.getByRole("status")).toHaveTextContent("Review waits until KubeGlass knows whether your user may label shop-web.");
      release();
      await waitFor(() => expect(screen.getByRole("button", { name: "Review changes" })).toBeEnabled());
      expect(web).toBeChecked();
    });
  });

  describe("a namespace deleted while the dialog is open", () => {
    const shop = { name: "shop", namespaces: ["legacy", "shop-old"], fromHeadlamp: [] };
    const before = [...NAMESPACES, ns("shop-old", { [PROJECT_LABEL]: "shop" })];
    const after = { name: "shop", namespaces: ["legacy"], fromHeadlamp: [] };
    function openThenDelete() {
      const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
      const onDone = vi.fn();
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
      const view = render(<ProjectDialog namespaces={before} projects={[shop]} project={shop} onClose={vi.fn()} onDone={onDone} />, { wrapper });
      // The page drops it from the list and from the project.
      view.rerender(<ProjectDialog namespaces={NAMESPACES} projects={[after]} project={after} onClose={vi.fn()} onDone={onDone} />);
      return { ...view, onDone, client };
    }

    // It stayed picked: Review planned to add it, which failed, and it wasn't listed to uncheck.
    it("drops out of the changes, and the dialog says so", async () => {
      answer();
      openThenDelete();
      expect(screen.getByRole("status")).toHaveTextContent("shop-old was deleted, so it is left out.");
      expect(screen.getByText("1 picked")).toBeInTheDocument();
      await clickWhenReady("Review changes");
      expect(screen.getByText("Nothing would change.")).toBeInTheDocument();
      expect(applied()).toEqual([]);
    });

    it("leaves the project with nothing once the last one listed is taken out, so it is a removal", async () => {
      answer();
      const { onDone } = openThenDelete();
      await waitFor(() => expect(screen.getByRole("checkbox", { name: /legacy/ })).not.toHaveAttribute("aria-disabled", "true"));
      await userEvent.click(screen.getByRole("checkbox", { name: /legacy/ }));
      await clickWhenReady("Review removal");
      await screen.findByText(/Take legacy out of shop/);
      await userEvent.click(screen.getByRole("button", { name: "Remove project" }));
      await waitFor(() => expect(onDone).toHaveBeenCalledWith(undefined));
      expect(applied().map(([, body]) => body)).toEqual([{ project: "shop", remove: ["legacy"] }, { project: "shop", remove: ["legacy"] }]);
    });
  });

  it("starts from the answers the page already has", async () => {
    answer();
    const client = new QueryClient();
    client.setQueryData(["authz", "label-namespaces"], { create: false, all: false, readOnly: false });
    client.setQueryData(["authz", "label-namespace", "legacy"], { allowed: true });
    renderDialog({ project: { name: "shop", namespaces: ["legacy"], fromHeadlamp: [] } }, client);
    // Known at once: nothing waits, nothing is asked about it again.
    expect(screen.getByLabelText("Name")).not.toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Remove project" })).toBeEnabled();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(askedAbout()).toEqual([]);
  });

  it("puts the name back when a lock arrives after it was changed", async () => {
    answer();
    const client = new QueryClient();
    client.setQueryData(["authz", "label-namespaces"], { create: false, all: false, readOnly: false });
    client.setQueryData(["authz", "label-namespace", "legacy"], { allowed: true });
    client.setQueryData(["authz", "label-namespace", "shop-old"], { allowed: true });
    renderDialog({ namespaces: [...NAMESPACES, ns("shop-old", { [PROJECT_LABEL]: "shop" })], project: { name: "shop", namespaces: ["legacy", "shop-old"], fromHeadlamp: [] } }, client);
    const name = screen.getByLabelText("Name");
    await userEvent.type(name, "-new");
    expect(name).toHaveValue("shop-new");
    act(() => { client.setQueryData(["authz", "label-namespace", "shop-old"], { allowed: false, binding: "patch namespaces in shop-old" }); });
    await waitFor(() => expect(name).toHaveValue("shop"));
    expect(name).toHaveAttribute("readonly");
  });
});
