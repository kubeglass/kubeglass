// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import { appMutationCache } from "@/lib/mutation-errors";

const { get, post, del, toast, state } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  del: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), apiError: vi.fn(), warning: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
  state: { admin: true },
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get, post, delete: del } }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));
vi.mock("@/hooks/security/usePermissions", () => ({ useReadOnly: () => false, useWhoAmI: () => ({ data: { isAdmin: state.admin } }) }));

import { ConfirmProvider } from "@/components/dialogs/ConfirmDialog";

import HelmCatalogPage from "../HelmCatalogPage";

function Where() {
  return <output data-testid="where">{useLocation().search}</output>;
}

function renderPage() {
  render(
    <QueryClientProvider client={new QueryClient({ mutationCache: appMutationCache(), defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/apps?tab=catalog"]}><HelmCatalogPage /><Where /><ConfirmProvider /></MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("HelmCatalogPage", () => {
  beforeEach(() => {
    state.admin = true;
    get.mockReset();
    post.mockReset();
    del.mockReset();
    for (const f of Object.values(toast)) f.mockReset();
    // The server has bitnami, at a mirror of its own.
    get.mockImplementation((path: string) => Promise.resolve({ data: path === "/api/v1/helm/repos" ? [{ name: "bitnami", url: "https://mirror.example.com/bitnami/" }] : [] }));
  });

  // Bitnami's public URL isn't the mirror's, so the catalog offers it; the
  // name is the mirror's, so the server refuses to replace it.
  it("offers to update the repository a name is taken by instead of replacing it", async () => {
    post.mockImplementation((path: string) => path === "/api/v1/helm/repos"
      ? Promise.reject(new ApiError(409, "Conflict", { error: "repo_name_taken", message: "a repository named \"bitnami\" already exists, at https://mirror.example.com/bitnami; pick another name, or update \"bitnami\" instead" }))
      : Promise.resolve({ data: [{ name: "bitnami", updated: "2026-10-12T10:00:00Z" }] }));
    renderPage();
    const popular = (await screen.findByText("Popular repositories")).closest("div")!;
    fireEvent.click(within(popular).getByRole("button", { name: "bitnami" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("already exists, at https://mirror.example.com/bitnami");
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("bitnami");
    fireEvent.click(screen.getByRole("button", { name: "Update bitnami instead" }));
    await waitFor(() => expect(post).toHaveBeenLastCalledWith("/api/v1/helm/repos/update?name=bitnami", undefined, expect.anything()));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Updated the index of repo "bitnami"'));
    // The address follows the toast, after React renders the navigation.
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("repo=bitnami"));
  });

  // The same name and URL again fetch the index; with other credentials,
  // the server keeps them instead of the old ones.
  it("says what adding a repository that is there did", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    for (const [status, said] of [["exists", 'Updated the index of repo "bitnami"'], ["updated", 'Updated the credentials of repo "bitnami"'], ["added", 'Added repo "bitnami"']]) {
      post.mockResolvedValueOnce({ data: { status, name: "bitnami" } });
      if (!screen.queryByRole("textbox", { name: "Name" })) fireEvent.click(screen.getByRole("button", { name: "Add repository" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "bitnami" } });
      fireEvent.change(screen.getByRole("textbox", { name: "URL" }), { target: { value: "https://ci:n3w@mirror.example.com/bitnami/" } });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith(said));
    }
  });

  // Enter in the form did nothing (no form, Add a plain button), and the focus
  // stayed on Add repository, so a keyboard user tabbed back into the form.
  it("takes the focus into the add form, and Enter adds", async () => {
    const user = userEvent.setup();
    post.mockResolvedValue({ data: { status: "added", name: "podinfo" } });
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Add repository" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveFocus();
    await user.keyboard("podinfo");
    await user.tab();
    expect(screen.getByRole("textbox", { name: "URL" })).toHaveFocus();
    await user.keyboard("https://stefanprodan.github.io/podinfo{Enter}");
    await waitFor(() => expect(post).toHaveBeenCalledWith("/api/v1/helm/repos", { name: "podinfo", url: "https://stefanprodan.github.io/podinfo" }, expect.anything()));
  });

  // A repository added for a one-off install stayed in the catalog, and every
  // Check for updates fetched it: only helm repo remove under KubeGlass's HOME took it out.
  it("removes a repository after asking, as helm repo remove does", async () => {
    del.mockResolvedValue({ data: { status: "removed", name: "bitnami" } });
    renderPage();
    const yours = (await screen.findByText("Your repositories")).closest("div")!;
    fireEvent.click(await within(yours).findByRole("button", { name: "Remove repository bitnami" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove repository bitnami?" });
    expect(dialog).toHaveTextContent("Remove repository bitnami?");
    expect(dialog).toHaveTextContent("Releases installed from its charts keep running");
    expect(del).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("/api/v1/helm/repos/bitnami"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Removed repo "bitnami"'));
  });

  // The trash button the focus came back to went with the repository, and the focus fell to the page.
  it("gives the focus to the next repository after a remove, or to Add repository when none is left", async () => {
    // The server's repositories, which a remove takes one from.
    let repos = [{ name: "bitnami", url: "https://charts.bitnami.com/bitnami" }, { name: "podinfo", url: "https://stefanprodan.github.io/podinfo" }];
    get.mockImplementation((path: string) => Promise.resolve({ data: path === "/api/v1/helm/repos" ? repos : [] }));
    del.mockImplementation((path: string) => {
      repos = repos.filter((r) => !path.endsWith(`/${r.name}`));
      return Promise.resolve({ data: { status: "removed" } });
    });
    renderPage();
    const yours = (await screen.findByText("Your repositories")).closest("div")!;
    fireEvent.click(await within(yours).findByRole("button", { name: "Remove repository bitnami" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(within(yours).getByRole("button", { name: "podinfo" })).toHaveFocus());
    await waitFor(() => expect(within(yours).queryByRole("button", { name: "bitnami" })).toBeNull());
    fireEvent.click(within(yours).getByRole("button", { name: "Remove repository podinfo" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Add repository" })).toHaveFocus());
  });

  it("offers no remove to a user who may not change the repositories", async () => {
    state.admin = false;
    renderPage();
    await screen.findByText("Your repositories");
    expect(screen.queryByRole("button", { name: "Remove repository bitnami" })).toBeNull();
  });

  // The tab was blank: no repository, and nothing that may add one.
  it("tells a user who may not add repositories that none are set up", async () => {
    state.admin = false;
    get.mockImplementation(() => Promise.resolve({ data: [] }));
    renderPage();
    expect(await screen.findByText("No chart repositories are set up")).toBeInTheDocument();
    expect(screen.getByText("A KubeGlass admin can add one.")).toBeInTheDocument();
  });

  it("says the repositories couldn't be listed, with Try again, and offers no popular ones meanwhile", async () => {
    get.mockImplementation(() => Promise.reject(new ApiError(500, "Internal Server Error", { error: "internal", message: "the repositories file can't be read" })));
    renderPage();
    expect(await screen.findByRole("button", { name: /Try again|Retry/ })).toBeInTheDocument();
    expect(screen.queryByText("Popular repositories")).toBeNull();
  });

  it("offers no popular repositories while the list loads, so none already set up is offered", () => {
    get.mockImplementation(() => new Promise(() => {}));
    renderPage();
    expect(screen.queryByText("Popular repositories")).toBeNull();
  });

  // Its only message was the app-wide toast, which the hook turns off.
  it("says when updating the repositories that weren't searched fails", async () => {
    get.mockImplementation((path: string) => (path === "/api/v1/helm/repos"
      ? Promise.resolve({ data: [{ name: "bitnami", url: "https://charts.bitnami.com/bitnami" }] })
      : Promise.reject(new ApiError(404, "Not Found", { error: "not_found", message: "no index" }))));
    post.mockRejectedValue(new ApiError(502, "Bad Gateway", { error: "upstream", message: "index unreachable" }));
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Update repositories" }));
    await waitFor(() => expect(toast.apiError).toHaveBeenCalledTimes(1));
    expect(toast.apiError.mock.calls[0]![0]).toBe("Couldn't check for updates");
  });

  // A repository that can't be reached comes in the answer, not as a failed request: the notice's button said nothing of it.
  it("says which repositories the notice's Update repositories couldn't update", async () => {
    get.mockImplementation((path: string) => (path === "/api/v1/helm/repos"
      ? Promise.resolve({ data: [{ name: "bitnami", url: "https://charts.bitnami.com/bitnami" }] })
      : Promise.reject(new ApiError(404, "Not Found", { error: "not_found", message: "no index" }))));
    post.mockResolvedValue({ data: [{ name: "bitnami", error: '"bitnami" can\'t be reached or has no valid index: 503 Service Unavailable' }] });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Update repositories" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith('"bitnami" can\'t be reached or has no valid index: 503 Service Unavailable');
    expect(toast.apiError).not.toHaveBeenCalled();
  });

  it("says once that the repository a name is taken by couldn't be updated", async () => {
    post.mockImplementation((path: string) => path === "/api/v1/helm/repos"
      ? Promise.reject(new ApiError(409, "Conflict", { error: "repo_name_taken", message: "a repository named \"bitnami\" already exists, at https://mirror.example.com/bitnami; pick another name, or update \"bitnami\" instead" }))
      : Promise.resolve({ data: [{ name: "bitnami", error: '"bitnami" can\'t be reached or has no valid index: 503 Service Unavailable' }] }));
    renderPage();
    const popular = (await screen.findByText("Popular repositories")).closest("div")!;
    fireEvent.click(within(popular).getByRole("button", { name: "bitnami" }));
    fireEvent.click(await screen.findByRole("button", { name: "Update bitnami instead" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  // The header's button hid the panel, and with it the add's only message,
  // while the add still counted as shown.
  it.each([["the header's button", "Add repository"], ["Cancel", "Cancel"]])("says an add failed after the panel was closed with %s", async (_how, button) => {
    let fail: (e: unknown) => void = () => {};
    post.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "mine" } });
    fireEvent.change(screen.getByRole("textbox", { name: "URL" }), { target: { value: "https://charts.example.com/" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: button }));
    expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
    fail(new ApiError(502, "Bad Gateway", { error: "upstream", message: "index unreachable" }));
    await waitFor(() => expect(toast.apiError).toHaveBeenCalledTimes(1));
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
  });

  it("leaves adding and updating the server's repositories to admins", async () => {
    state.admin = false;
    renderPage();
    expect(await screen.findByRole("button", { name: "bitnami" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add repository" })).toBeNull();
    expect(screen.queryByText("Popular repositories")).toBeNull();
  });
});
