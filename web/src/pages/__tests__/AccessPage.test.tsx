// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { AccessMatrixResponse, OwnAccessResponse, WhoCanAnswer, WhoCanEntry } from "@/types/rbac";

// The server's answer for a test cluster (internal/api TestHandleGetAccessMatrix_Shape
// writes it), so the page is tested against what the server really sends.
import golden from "../../../../internal/api/testdata/rbac-matrix.json";

interface QueryState<T> { data: T | undefined; error: Error | null; isLoading: boolean; isFetching: boolean; errorUpdatedAt?: number }

const { state } = vi.hoisted(() => ({
  state: {
    matrixArgs: [] as unknown[],
    matrix: null as QueryState<AccessMatrixResponse> | null,
    own: null as QueryState<OwnAccessResponse> | null,
    ownArgs: [] as unknown[],
    whoCan: [] as WhoCanEntry[],
    whoCanError: null as Error | null,
    whoCanPartial: null as Partial<WhoCanAnswer> | null,
    createRole: vi.fn(),
    createBinding: vi.fn(),
    mobile: false,
  },
}));

vi.mock("@/hooks/ui/useIsMobile", () => ({ useIsMobile: () => state.mobile }));

vi.mock("@/hooks/security/usePermissions", () => ({ useReadOnly: () => false }));
vi.mock("@/hooks/security/useRBAC", () => ({
  useClusterIdentity: () => ({ data: { user: "jane", groups: ["system:authenticated"] }, isLoading: false }),
  useAccessMatrix: (...args: unknown[]) => {
    state.matrixArgs = args;
    return { ...(state.matrix ?? { data: golden.data as AccessMatrixResponse, isLoading: false, isFetching: false, error: null }), refetch: () => {} };
  },
  useOwnAccess: (...args: unknown[]) => {
    state.ownArgs = args;
    return { ...(state.own ?? { data: undefined, isLoading: true, isFetching: true, error: null }), refetch: () => {} };
  },
  useWhoCan: (_verb: string, _resource: string, _ns: string | undefined, enabled: boolean) => (
    { data: enabled && !state.whoCanError ? { entries: state.whoCan, ...(state.whoCanPartial ?? {}) } : undefined, isLoading: false, isFetching: false, error: state.whoCanError, refetch: () => {} }
  ),
  useCreateRole: () => ({ mutate: state.createRole, isPending: false, reset: () => {} }),
  useCreateBinding: () => ({ mutate: state.createBinding, isPending: false, reset: () => {} }),
}));

import AccessPage from "../security/AccessPage";

const refusal = new ApiError(403, "Forbidden", {
  error: "forbidden",
  message: "your Kubernetes permissions do not allow listing the bindings that say who has access here",
  detail: 'rolebindings.rbac.authorization.k8s.io is forbidden: User "system:serviceaccount:demo:viewer" cannot list resource "rolebindings" in API group "rbac.authorization.k8s.io" in the namespace "demo"\nclusterrolebindings.rbac.authorization.k8s.io is forbidden: User "system:serviceaccount:demo:viewer" cannot list resource "clusterrolebindings" in API group "rbac.authorization.k8s.io" at the cluster scope',
});

const renderAt = (path: string) => render(<MemoryRouter initialEntries={[path]}><AccessPage /></MemoryRouter>);
const rowWith = (text: string) => screen.getAllByRole("row").find((r) => r.textContent?.includes(text))!;
const cells = (row: HTMLElement) => within(row).getAllByRole("gridcell").map((c) => c.textContent);

describe("AccessPage", () => {
  beforeEach(() => {
    useAppStore.setState({ currentNamespace: "all" });
    state.matrix = null;
    state.own = null;
    state.ownArgs = [];
    state.whoCan = [];
    state.whoCanError = null;
    state.whoCanPartial = null;
    state.createRole.mockReset();
    state.createBinding.mockReset();
    state.mobile = false;
  });

  it("shows your own access by default, with your groups", () => {
    renderAt("/security?tab=access");
    expect(state.matrixArgs[0]).toEqual({ kind: "User", name: "jane", groups: ["system:authenticated"] });
    expect(screen.getByText(/Your access, as/)).toHaveTextContent("Your access, as jane. Bindings to system:authenticated count too. Rules in every namespace.");
  });

  it("draws the server's matrix: one column per verb and the role that grants it", () => {
    renderAt("/security?tab=access");
    // The grants toggle, Resource, Where, get … delete, Other verbs, Granted by
    expect(cells(rowWith("deployments"))).toEqual(["", "deploymentsapps", "All namespaces", "Allowed", "Allowed", "Allowed", "Not allowed", "Not allowed", "Not allowed", "Not allowed", "–", "ClusterRoleview"]);
    expect(cells(rowWith("app-token"))).toEqual(["", "secretscoreonly app-token", "demo", "Allowed", "Not allowed", "Not allowed", "Not allowed", "Not allowed", "Not allowed", "Not allowed", "–", "Roleone-secret"]);
    const wildcard = cells(rowWith("all resources"));
    expect(wildcard.slice(3, 10)).toEqual(Array(7).fill("Allowed"));
    expect(wildcard[10]).toBe("every verb");
    expect(within(rowWith("deployments")).getByRole("link", { name: "view" })).toHaveAttribute("href", "/resources/clusterroles/view");
  });

  it("looks up someone else from the form, and a service account by its full name", () => {
    renderAt("/security?tab=access");
    fireEvent.change(screen.getByRole("combobox", { name: "Subject kind" }), { target: { value: "ServiceAccount" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Service account namespace" }), { target: { value: "ci" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Subject name" }), { target: { value: "builder" } });
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(state.matrixArgs[0]).toEqual({ kind: "ServiceAccount", name: "builder", namespace: "ci" });
    fireEvent.click(screen.getByRole("button", { name: "Show my access" }));
    expect(state.matrixArgs[0]).toMatchObject({ kind: "User", name: "jane" });
  });

  // A first visit looked up default/test-viewer: the namespace picked arrived after the form had taken "default".
  it("puts a service account in the namespace picked, also one picked after the page opened, until you type another", () => {
    renderAt("/security?tab=access");
    act(() => { useAppStore.setState({ currentNamespace: "kg-home" }); });
    fireEvent.change(screen.getByRole("combobox", { name: "Subject kind" }), { target: { value: "ServiceAccount" } });
    expect(screen.getByRole("textbox", { name: "Service account namespace" })).toHaveValue("kg-home");
    fireEvent.change(screen.getByRole("textbox", { name: "Subject name" }), { target: { value: "test-viewer" } });
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(state.matrixArgs[0]).toEqual({ kind: "ServiceAccount", name: "test-viewer", namespace: "kg-home" });
  });

  // Typed as Who can writes it, it was looked up as kg-home/kg-home/test-viewer.
  it("splits a service account typed as namespace/name or by its user name, and says why what can't be one isn't", () => {
    renderAt("/security?tab=access");
    fireEvent.change(screen.getByRole("combobox", { name: "Subject kind" }), { target: { value: "ServiceAccount" } });
    const name = screen.getByRole("textbox", { name: "Subject name" });
    fireEvent.change(name, { target: { value: "ci/builder" } });
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(state.matrixArgs[0]).toEqual({ kind: "ServiceAccount", name: "builder", namespace: "ci" });
    expect(screen.getByRole("textbox", { name: "Service account namespace" })).toHaveValue("ci");
    fireEvent.change(screen.getByRole("textbox", { name: "Subject name" }), { target: { value: "system:serviceaccount:kg-home:test-viewer" } });
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(state.matrixArgs[0]).toEqual({ kind: "ServiceAccount", name: "test-viewer", namespace: "kg-home" });
    fireEvent.change(screen.getByRole("textbox", { name: "Subject name" }), { target: { value: "a/b/c" } });
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.getByRole("alert")).toHaveTextContent("“b/c” can't be a ServiceAccount's name. Type its name, or namespace/name.");
    expect(screen.getByRole("textbox", { name: "Subject name" })).toHaveAccessibleDescription(/can't be a ServiceAccount's name/);
    expect(state.matrixArgs[0]).toEqual({ kind: "ServiceAccount", name: "test-viewer", namespace: "kg-home" });
  });

  it("binds a service account in the binding's namespace, the one picked, unless it says another", () => {
    renderAt("/security?tab=access&view=create");
    act(() => { useAppStore.setState({ currentNamespace: "shop" }); });
    fireEvent.click(screen.getByRole("button", { name: "Binding" }));
    expect(screen.getByRole("textbox", { name: "Namespace" })).toHaveValue("shop");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "ci-view" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Role name" }), { target: { value: "view" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Subject kind" }), { target: { value: "ServiceAccount" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Subject name" }), { target: { value: "a/b/c" } });
    expect(screen.getByRole("alert")).toHaveTextContent("can't be a ServiceAccount's name");
    expect(screen.getByRole("button", { name: /Next/ })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Subject name" }), { target: { value: "deployer" } });
    fireEvent.click(screen.getByRole("button", { name: "Add subject" }));
    fireEvent.change(screen.getAllByRole("combobox", { name: "Subject kind" })[1]!, { target: { value: "ServiceAccount" } });
    fireEvent.change(screen.getAllByRole("textbox", { name: "Subject name" })[1]!, { target: { value: "ci/builder" } });
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    expect(screen.getByText("ServiceAccount:shop/deployer")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create RoleBinding" }));
    expect(state.createBinding).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "shop", subjects: [{ kind: "ServiceAccount", name: "deployer", namespace: "shop" }, { kind: "ServiceAccount", name: "builder", namespace: "ci" }] }),
      expect.anything(),
    );
  });

  it("tells a user who may not read the bindings so, and shows what the API server says they may do instead", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    state.matrix = { data: undefined, error: refusal, isLoading: false, isFetching: false };
    state.own = {
      data: { namespace: "demo", incomplete: false, rules: [
        { apiGroup: "", resource: "pods", verbs: ["get", "list", "watch"] },
        { apiGroup: "authorization.k8s.io", resource: "selfsubjectrulesreviews", verbs: ["create"] },
      ] },
      error: null, isLoading: false, isFetching: false,
    };
    renderAt("/security?tab=access");
    expect(screen.getByRole("heading", { name: "You can't see who has access in demo" })).toBeInTheDocument();
    expect(screen.getByText(/rolebindings.rbac.authorization.k8s.io is forbidden/)).toHaveTextContent('User "system:serviceaccount:demo:viewer" cannot list resource "rolebindings"');
    // The matrix's words for a matrix it doesn't have aren't there, nor a skeleton.
    expect(screen.queryByText(/Your access, as/)).toBeNull();
    expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();

    expect(state.ownArgs).toEqual(["demo", true]);
    expect(screen.getByRole("heading", { name: "Your own access in demo" })).toBeInTheDocument();
    expect(screen.getByText("What the API server says you may do here.")).toBeInTheDocument();
    // Resource, get … delete, Other verbs: no Where or Granted by, which only bindings say.
    expect(cells(rowWith("pods"))).toEqual(["podscore", "Allowed", "Allowed", "Allowed", "Not allowed", "Not allowed", "Not allowed", "Not allowed", "–"]);
    expect(cells(rowWith("selfsubjectrulesreviews")).slice(4, 5)).toEqual(["Allowed"]);
    expect(screen.queryByRole("columnheader", { name: "Granted by" })).toBeNull();
  });

  it("says the access shown is yours when the matrix asked about someone else was refused", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    state.matrix = { data: undefined, error: refusal, isLoading: false, isFetching: false };
    state.own = { data: { namespace: "demo", rules: [], incomplete: true }, error: null, isLoading: false, isFetching: false };
    renderAt("/security?tab=access&subject=system:serviceaccount:ci:builder");
    expect(screen.getByText(/What the API server says/)).toHaveTextContent(
      "What the API server says you may do here. Without the bindings KubeGlass can't work out the access of ci/builder, so this is yours. The API server says this list may be incomplete: another authorizer, such as a webhook, can allow more.",
    );
    expect(screen.getByText("The API server lists nothing you may do here.")).toBeInTheDocument();
  });

  it("says the API server couldn't read some of your rules, with its words under Details, apart from an incomplete list", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    state.matrix = { data: undefined, error: refusal, isLoading: false, isFetching: false };
    const missing = 'clusterroles.rbac.authorization.k8s.io "gone" not found';
    state.own = { data: { namespace: "demo", rules: [], incomplete: false, evaluationError: missing }, error: null, isLoading: false, isFetching: false };
    renderAt("/security?tab=access");
    expect(screen.getByText(/What the API server says/)).toHaveTextContent("What the API server says you may do here. The API server couldn't read all of your rules.");
    expect(screen.queryByText(/another authorizer/)).toBeNull();
    expect(screen.getByText(missing)).toBeInTheDocument();
  });

  it("asks for a namespace when every namespace's matrix is refused, since the API server answers one at a time", () => {
    state.matrix = { data: undefined, error: refusal, isLoading: false, isFetching: false };
    renderAt("/security?tab=access");
    expect(screen.getByRole("heading", { name: "You can't see who has access across the cluster" })).toBeInTheDocument();
    expect(screen.getByText("Pick a namespace in the namespace picker to see what you may do there.")).toBeInTheDocument();
  });

  it("ends loading when your own access fails too", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    state.matrix = { data: undefined, error: refusal, isLoading: false, isFetching: false };
    state.own = { data: undefined, error: new ApiError(502, "Bad Gateway", { error: "api_unreachable", message: "the cluster's API server didn't answer" }), isLoading: false, isFetching: false };
    renderAt("/security?tab=access");
    expect(screen.getByText("Couldn't load your own access")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();
  });

  it("says the API server refused to review your rules, not that you may read only some namespaces", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    state.matrix = { data: undefined, error: refusal, isLoading: false, isFetching: false };
    const refused = new ApiError(403, "Forbidden", {
      error: "forbidden",
      message: "the API server refused to review what you may do here",
      detail: 'User "system:serviceaccount:kubeglass:kubeglass" cannot impersonate resource "groups" in API group "" at the cluster scope',
    });
    state.own = { data: undefined, error: refused, isLoading: false, isFetching: false };
    renderAt("/security?tab=access");
    expect(screen.getByText("Couldn't load your own access")).toBeInTheDocument();
    expect(screen.getByText("The API server refused to review what you may do here.")).toBeInTheDocument();
    expect(screen.queryByText(/namespace picker/)).toBeNull();
  });

  it("goes on showing an error while it asks again, rather than loading", () => {
    const failed = new ApiError(500, "Internal Server Error", { error: "internal_error", message: "failed to compute access matrix" });
    state.matrix = { data: undefined, error: failed, isLoading: false, isFetching: false, errorUpdatedAt: 1 };
    const { rerender } = renderAt("/security?tab=access");
    expect(screen.getByText("Couldn't load the access matrix")).toBeInTheDocument();
    // React Query clears the error of a query with no data when it asks again, and keeps when it failed.
    state.matrix = { data: undefined, error: null, isLoading: true, isFetching: true, errorUpdatedAt: 1 };
    rerender(<MemoryRouter initialEntries={["/security?tab=access"]}><AccessPage /></MemoryRouter>);
    expect(screen.getByText("Couldn't load the access matrix")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();
    // Its answer replaces it.
    state.matrix = { data: golden.data as AccessMatrixResponse, error: null, isLoading: false, isFetching: false };
    rerender(<MemoryRouter initialEntries={["/security?tab=access"]}><AccessPage /></MemoryRouter>);
    expect(screen.queryByText("Couldn't load the access matrix")).toBeNull();
    expect(rowWith("deployments")).toBeDefined();
  });

  it("says which lists a partial answer couldn't read, and the bindings to roles it couldn't read", () => {
    state.matrix = {
      data: {
        ...(golden.data as AccessMatrixResponse),
        refused: [
          { kind: "ClusterRoleBindings", reason: 'clusterrolebindings.rbac.authorization.k8s.io is forbidden: User "jane" cannot list resource "clusterrolebindings"' },
          { kind: "ClusterRoles", reason: 'clusterroles.rbac.authorization.k8s.io is forbidden: User "jane" cannot list resource "clusterroles"' },
        ],
        unread: [{ roleKind: "ClusterRole", role: "admin", bindingKind: "RoleBinding", binding: "team-admin", namespace: "demo" }],
      },
      error: null, isLoading: false, isFetching: false,
    };
    renderAt("/security?tab=access");
    expect(screen.getByText("You may not list ClusterRoleBindings and ClusterRoles, so access they give isn't shown here.")).toBeInTheDocument();
    expect(screen.getByText(/These bindings give roles you may not read/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "team-admin" })).toHaveAttribute("href", "/resources/rolebindings/demo/team-admin");
    // The matrix is still there.
    expect(rowWith("deployments")).toBeDefined();
  });

  it("lists who can, with the role, the binding and where it applies", () => {
    state.whoCan = [
      { subject: "jane", subjectKind: "User", roleName: "pod-editor", roleKind: "Role", binding: "jane-edit", bindingKind: "RoleBinding", bindingNamespace: "demo" },
      { subject: "builder", subjectKind: "ServiceAccount", namespace: "ci", roleName: "edit", roleKind: "ClusterRole", binding: "ci-edit", bindingKind: "ClusterRoleBinding" },
    ];
    renderAt("/security?tab=access&view=whocan&verb=delete&resource=pods");
    expect(cells(rowWith("jane"))).toEqual(["Userjane", "Rolepod-editor", "RoleBindingjane-edit", "demo"]);
    expect(cells(rowWith("builder"))).toEqual(["ServiceAccountci/builder", "ClusterRoleedit", "ClusterRoleBindingci-edit", "All namespaces"]);
    expect(within(rowWith("jane")).getByRole("link", { name: "pod-editor" })).toHaveAttribute("href", "/resources/roles/demo/pod-editor");
  });

  it("shows your own access as the API server says it when some lists were refused, as the matrix would leave it out", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    state.matrix = {
      data: {
        subject: { kind: "User", name: "jane" }, groups: [], namespace: "demo", rules: [],
        refused: [{ kind: "ClusterRoles", reason: 'clusterroles.rbac.authorization.k8s.io is forbidden: User "jane" cannot list resource "clusterroles"' }],
        unread: [{ roleKind: "ClusterRole", role: "admin", bindingKind: "RoleBinding", binding: "jane-admin", namespace: "demo" }],
      },
      error: null, isLoading: false, isFetching: false,
    };
    state.own = { data: { namespace: "demo", incomplete: false, rules: [{ apiGroup: "apps", resource: "deployments", verbs: ["*"] }] }, error: null, isLoading: false, isFetching: false };
    renderAt("/security?tab=access");
    expect(screen.getByText("You may not list ClusterRoles, so below is what the API server says you may do here.")).toBeInTheDocument();
    expect(screen.getByText("These bindings give you roles whose rules you may not read:")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "jane-admin" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Your own access in demo" })).toBeInTheDocument();
    expect(cells(rowWith("deployments"))[0]).toBe("deploymentsapps");
    expect(screen.queryByText("No binding gives this subject access here.")).toBeNull();
  });

  it("says a partial matrix with no rows found none in what you may read", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    state.matrix = {
      data: { subject: { kind: "User", name: "bob" }, groups: [], namespace: "demo", rules: [], refused: [{ kind: "ClusterRoleBindings", reason: "forbidden" }] },
      error: null, isLoading: false, isFetching: false,
    };
    renderAt("/security?tab=access&subject=bob");
    expect(screen.getByText("No binding you may read gives this subject access here.")).toBeInTheDocument();
    expect(state.ownArgs).toEqual([]);
  });

  // A namespace's admin, who may not read the admin role, was told nobody may delete pods.
  it("lists you first in who can when the API server says you may, by your bindings to roles you may not read", () => {
    useAppStore.setState({ currentNamespace: "kg-home" });
    const adminBinding = { roleKind: "ClusterRole" as const, role: "admin", bindingKind: "RoleBinding" as const, binding: "test-nsadmin-admin", namespace: "kg-home" };
    const refused = [{ kind: "ClusterRoles" as const, reason: "clusterroles.rbac.authorization.k8s.io is forbidden" }];
    state.whoCanPartial = { refused, unread: [adminBinding] };
    state.matrix = { data: { subject: { kind: "User", name: "jane" }, groups: [], namespace: "kg-home", rules: [], refused, unread: [adminBinding] }, error: null, isLoading: false, isFetching: false };
    state.own = { data: { namespace: "kg-home", incomplete: false, rules: [{ apiGroup: "", resource: "pods", verbs: ["get", "list", "delete"] }] }, error: null, isLoading: false, isFetching: false };
    renderAt("/security?tab=access&view=whocan&verb=delete&resource=pods");
    const [first] = screen.getAllByRole("status");
    expect(first).toHaveTextContent("The API server says you have delete on pods here, through one of these bindings to roles you may not read:");
    expect(within(first!).getByRole("link", { name: "test-nsadmin-admin" })).toHaveAttribute("href", "/resources/rolebindings/kg-home/test-nsadmin-admin");
    expect(state.ownArgs).toEqual(["kg-home", true]);
    expect(state.matrixArgs[0]).toMatchObject({ kind: "User", name: "jane" });
  });

  it("names your binding to a role that grants it, and says nothing of you when the API server says you may not", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    const grant = { roleKind: "Role" as const, role: "pod-editor", bindingKind: "RoleBinding" as const, binding: "jane-edit", namespace: "demo" };
    state.whoCan = [{ subject: "jane", subjectKind: "User", roleName: "pod-editor", roleKind: "Role", binding: "jane-edit", bindingKind: "RoleBinding", bindingNamespace: "demo" }];
    state.matrix = { data: { subject: { kind: "User", name: "jane" }, groups: [], namespace: "demo", rules: [{ apiGroup: "", resource: "pods", namespace: "demo", verbs: ["delete"], grants: [grant] }] }, error: null, isLoading: false, isFetching: false };
    state.own = { data: { namespace: "demo", incomplete: false, rules: [{ apiGroup: "", resource: "pods", verbs: ["*"] }] }, error: null, isLoading: false, isFetching: false };
    const { unmount } = renderAt("/security?tab=access&view=whocan&verb=delete&resource=pods");
    expect(screen.getByRole("status")).toHaveTextContent("Your bindings give you delete on pods here:");
    expect(within(screen.getByRole("status")).getByRole("link", { name: "jane-edit" })).toBeInTheDocument();
    unmount();
    state.own = { data: { namespace: "demo", incomplete: false, rules: [{ apiGroup: "", resource: "pods", verbs: ["get"] }] }, error: null, isLoading: false, isFetching: false };
    renderAt("/security?tab=access&view=whocan&verb=delete&resource=pods");
    expect(screen.queryByText(/give you delete/)).toBeNull();
  });

  // The server reads a resource in any case, so its list has Pods' subjects:
  // the box says what your rules give you on them too.
  it("counts your rules for a resource typed in another case", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    state.matrix = { data: { subject: { kind: "User", name: "jane" }, groups: [], namespace: "demo", rules: [] }, error: null, isLoading: false, isFetching: false };
    state.own = { data: { namespace: "demo", incomplete: false, rules: [{ apiGroup: "", resource: "pods", verbs: ["delete"] }] }, error: null, isLoading: false, isFetching: false };
    renderAt("/security?tab=access&view=whocan&verb=delete&resource=Pods");
    expect(screen.getByRole("status")).toHaveTextContent("you have delete on Pods here");
  });

  // "You may deletecollection pods here" read as a typo, and "You may * pods" as one too.
  it("says the verb asked about as a verb on a resource, also when it is * or deletecollection", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    state.matrix = { data: { subject: { kind: "User", name: "jane" }, groups: [], namespace: "demo", rules: [] }, error: null, isLoading: false, isFetching: false };
    state.own = { data: { namespace: "demo", incomplete: false, rules: [{ apiGroup: "", resource: "pods", verbs: ["*"] }] }, error: null, isLoading: false, isFetching: false };
    renderAt("/security?tab=access&view=whocan&verb=deletecollection&resource=pods");
    expect(screen.getByRole("status")).toHaveTextContent("The API server says you have deletecollection on pods here, through a binding you may not read.");
  });

  // A rule limited to named objects isn't access to every one: such a
  // subject is listed with the objects it may touch.
  it("lists a subject whose role names the objects with those objects only", () => {
    state.whoCan = [{ subject: "ann", subjectKind: "User", roleName: "one-secret", roleKind: "Role", binding: "ann-secret", bindingKind: "RoleBinding", bindingNamespace: "demo", limitedTo: ["tls-cert"] }];
    renderAt("/security?tab=access&view=whocan&verb=delete&resource=secrets");
    expect(within(rowWith("ann")).getByText("only tls-cert")).toBeInTheDocument();
    // A phone has room for little of the role column: the names wrap rather than being cut off.
    expect(within(rowWith("ann")).getByText("only tls-cert")).toHaveClass("whitespace-normal", "break-words");
    expect(within(rowWith("ann")).getByText("only tls-cert")).not.toHaveClass("truncate");
  });

  // On a phone the Subject column has room for "production/payments-…":
  // the name is cut in the middle, as the lists cut names, so its end shows.
  it("cuts a long subject in the middle, keeping the end that tells it apart", () => {
    state.whoCan = [{ subject: "payments-api-reader", subjectKind: "ServiceAccount", namespace: "production", roleName: "view", roleKind: "ClusterRole", binding: "payments-view", bindingKind: "RoleBinding", bindingNamespace: "production" }];
    renderAt("/security?tab=access&view=whocan&verb=get&resource=pods");
    const name = rowWith("payments-api-reader").querySelector("[data-full='production/payments-api-reader']");
    expect(name).toHaveAttribute("data-mt");
    expect(within(name as HTMLElement).getByText("-api-reader")).not.toHaveClass("truncate");
  });

  // On a phone the Role column, about eleven characters wide, cut
  // secret-reader to "secret-re…": role names are cut in the middle too,
  // keeping a shorter end there, and stay links.
  it("cuts a role name in the middle, keeping its end", () => {
    const tail = (name: string) => {
      const link = within(rowWith("ann")).getByRole("link", { name });
      expect(link).toHaveAttribute("href", `/resources/clusterroles/${name}`);
      const cut = link.querySelector(`[data-full='${name}']`);
      return cut?.hasAttribute("data-mt") ? cut.lastElementChild?.textContent : undefined;
    };
    state.whoCan = [{ subject: "ann", subjectKind: "User", roleName: "secret-reader-production", roleKind: "ClusterRole", binding: "ann-secrets", bindingKind: "ClusterRoleBinding" }];
    const { unmount } = renderAt("/security?tab=access&view=whocan&verb=get&resource=secrets");
    expect(tail("secret-reader-production")).toBe("-production");
    unmount();

    state.whoCan = [{ subject: "ann", subjectKind: "User", roleName: "secret-reader", roleKind: "ClusterRole", binding: "ann-secrets", bindingKind: "ClusterRoleBinding" }];
    const desktop = renderAt("/security?tab=access&view=whocan&verb=get&resource=secrets");
    expect(tail("secret-reader")).toBeUndefined();
    desktop.unmount();
    state.mobile = true;
    renderAt("/security?tab=access&view=whocan&verb=get&resource=secrets");
    expect(tail("secret-reader")).toBe("-reader");
  });

  // A name the cluster serves no resource by isn't a question about
  // anyone's access: the page says so, and names the resource a short name
  // or kind stands for, rather than that nobody may.
  it("says the cluster serves no resource by the name asked, rather than that nobody may", () => {
    state.whoCan = [{ subject: "admin", subjectKind: "User", roleName: "cluster-admin", roleKind: "ClusterRole", binding: "admins", bindingKind: "ClusterRoleBinding" }];
    state.whoCanPartial = { notServed: true, servedAs: "deployments.apps" };
    const { unmount } = renderAt("/security?tab=access&view=whocan&verb=get&resource=deploy");
    expect(screen.getByText("This cluster serves no resource named deploy. It stands for deployments.apps, the name rules give it.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Ask about deployments.apps" }));
    expect(screen.getByRole("textbox", { name: "Resource" })).toHaveValue("deployments.apps");
    // The button goes with the notice; focus stays in the form, not on the page.
    expect(screen.getByRole("textbox", { name: "Resource" })).toHaveFocus();
    unmount();

    state.whoCan = [];
    state.whoCanPartial = { notServed: true };
    renderAt("/security?tab=access&view=whocan&verb=get&resource=widgets.example.com");
    expect(screen.getByText(/This cluster serves no resource named widgets.example.com, so nobody can get it/)).toBeInTheDocument();
    expect(screen.queryByText(/No binding gives anyone/)).toBeNull();
  });

  // Without the cluster's discovery the server can't tell whether it
  // serves a custom resource: the page lists who the rules name, and says
  // why it can't tell.
  it("lists who the rules name when the cluster's resources couldn't be read, and says so", () => {
    state.whoCan = [{ subject: "ann", subjectKind: "User", roleName: "widgets-reader", roleKind: "ClusterRole", binding: "ann-widgets", bindingKind: "ClusterRoleBinding" }];
    state.whoCanPartial = { discoveryUnavailable: true };
    renderAt("/security?tab=access&view=whocan&verb=get&resource=widgets.example.com");
    expect(screen.getByText("KubeGlass couldn't read which resources this cluster serves, so it can't tell whether it serves widgets.example.com. The list is what the roles' rules say.")).toBeInTheDocument();
    expect(cells(rowWith("ann"))).toEqual(["Userann", "ClusterRolewidgets-reader", "ClusterRoleBindingann-widgets", "All namespaces"]);
    expect(screen.queryByText(/serves no resource named/)).toBeNull();
  });

  // RBAC can't limit create by name: a role that names objects gives
  // nothing for it, and isn't listed, which the page says.
  it("says why a role limited to named objects isn't listed for create", () => {
    state.whoCanPartial = { namedRulesIgnored: true };
    renderAt("/security?tab=access&view=whocan&verb=create&resource=secrets");
    expect(screen.getByText("Roles limited to named objects aren't listed: RBAC can't limit create to named objects, so they give nothing for it.")).toBeInTheDocument();
  });

  // The server says which group it matched a resource asked without one
  // in (pods in the core group), and You may matches your rules in it too.
  it("counts your rules in the group the server matched the resource in", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    state.whoCanPartial = { group: "" };
    state.matrix = { data: { subject: { kind: "User", name: "jane" }, groups: [], namespace: "demo", rules: [] }, error: null, isLoading: false, isFetching: false };
    state.own = { data: { namespace: "demo", incomplete: false, rules: [{ apiGroup: "", resource: "*", verbs: ["*"] }] }, error: null, isLoading: false, isFetching: false };
    const { unmount } = renderAt("/security?tab=access&view=whocan&verb=delete&resource=pods");
    expect(screen.getByRole("status")).toHaveTextContent("you have delete on pods here");
    unmount();
    // metrics.k8s.io's pods aren't the pods asked about.
    state.own = { data: { namespace: "demo", incomplete: false, rules: [{ apiGroup: "metrics.k8s.io", resource: "pods", verbs: ["delete"] }] }, error: null, isLoading: false, isFetching: false };
    renderAt("/security?tab=access&view=whocan&verb=delete&resource=pods");
    expect(screen.queryByText(/you have delete/)).toBeNull();
  });

  it("says in the same words when who can is refused", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    state.whoCanError = refusal;
    renderAt("/security?tab=access&view=whocan&verb=delete&resource=pods");
    expect(screen.getByRole("heading", { name: "You can't see who has access in demo" })).toBeInTheDocument();
    expect(screen.getByText(/may not list the RoleBindings and ClusterRoleBindings/)).toBeInTheDocument();
  });

  it("lists who can from the lists you may read, and says which you may not, as the matrix does", () => {
    useAppStore.setState({ currentNamespace: "demo" });
    state.whoCan = [{ subject: "jane", subjectKind: "User", roleName: "pod-editor", roleKind: "Role", binding: "jane-edit", bindingKind: "RoleBinding", bindingNamespace: "demo" }];
    state.whoCanPartial = {
      refused: [{ kind: "ClusterRoleBindings", reason: "forbidden" }, { kind: "ClusterRoles", reason: "forbidden" }],
      unread: [{ roleKind: "ClusterRole", role: "admin", bindingKind: "RoleBinding", binding: "team-admin", namespace: "demo" }],
    };
    renderAt("/security?tab=access&view=whocan&verb=delete&resource=pods");
    expect(screen.getByText("You may not list ClusterRoleBindings and ClusterRoles, so access they give isn't shown here.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "team-admin" })).toHaveAttribute("href", "/resources/rolebindings/demo/team-admin");
    expect(cells(rowWith("jane"))).toEqual(["Userjane", "Rolepod-editor", "RoleBindingjane-edit", "demo"]);
    expect(screen.queryByRole("heading", { name: /who has access/ })).toBeNull();
  });

  it("says a partial who can found no binding you may read", () => {
    state.whoCanPartial = { refused: [{ kind: "ClusterRoles", reason: "forbidden" }] };
    renderAt("/security?tab=access&view=whocan&verb=delete&resource=pods");
    expect(screen.getByText("No binding you may read gives anyone delete on pods.")).toBeInTheDocument();
  });

  // deployments aren't in the core group: a rule per API group, as kubectl
  // create role writes them, or the role grants nothing on them.
  it("creates a rule per API group, each with its own resources", () => {
    renderAt("/security?tab=access&view=create");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "deployer" } });
    const resources = screen.getByRole("group", { name: "Resources" });
    fireEvent.click(within(resources).getByRole("button", { name: "deployments" }));
    fireEvent.click(within(resources).getByRole("button", { name: "jobs" }));
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    expect(screen.getByText("Policy rules (3)")).toBeInTheDocument();
    const reviewed = screen.getAllByText((_, el) => el?.tagName === "P" && el.textContent.includes(" · ")).map((el) => el.textContent);
    expect(reviewed).toEqual(["get, list, watch · pods (core)", "get, list, watch · deployments (apps)", "get, list, watch · jobs (batch)"]);
    fireEvent.click(screen.getByRole("button", { name: "Create Role" }));
    const verbs = ["get", "list", "watch"];
    expect(state.createRole).toHaveBeenCalledWith(
      expect.objectContaining({ name: "deployer", rules: [
        { apiGroups: [""], resources: ["pods"], verbs },
        { apiGroups: ["apps"], resources: ["deployments"], verbs },
        { apiGroups: ["batch"], resources: ["jobs"], verbs },
      ] }),
      expect.anything(),
    );
  });

  it("creates a cluster-wide role as a ClusterRole", () => {
    renderAt("/security?tab=access&view=create");
    fireEvent.click(screen.getByRole("button", { name: "Cluster-wide" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "reader" } });
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    fireEvent.click(screen.getByRole("button", { name: "Create ClusterRole" }));
    expect(state.createRole).toHaveBeenCalledWith(
      expect.objectContaining({ name: "reader", clusterScoped: true, namespace: undefined }),
      expect.anything(),
    );
  });
});
