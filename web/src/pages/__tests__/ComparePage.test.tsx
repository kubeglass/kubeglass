// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode, SelectHTMLAttributes } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

type SelectOption = { value: string; label: string };
type MockSelectProps = SelectHTMLAttributes<HTMLSelectElement> & {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  children?: ReactNode;
};

const mockGet = vi.fn();

vi.mock("@/hooks/useFilterFocus", () => ({
  useFilterFocus: vi.fn(),
}));

vi.mock("@/components/resources/ResourceDiffViewer", () => ({
  ResourceDiffViewer: ({ leftYaml, rightYaml }: { leftYaml: string; rightYaml: string }) => (
    <div>
      <pre aria-label="left">{leftYaml}</pre>
      <pre aria-label="right">{rightYaml}</pre>
    </div>
  ),
}));

vi.mock("@/components/ui", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Select: ({ value, onChange, options, ...rest }: MockSelectProps) => (
    <select value={value} onChange={(event) => onChange(event.target.value)} {...rest}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));

vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<object>()),
  apiClient: { get: (...args: unknown[]) => mockGet(...args) },
}));

vi.mock("@/stores/appStore", () => ({
  useAppStore: (selector?: (state: { currentNamespace: string }) => unknown) =>
    selector ? selector({ currentNamespace: "default" }) : { currentNamespace: "default" },
}));

import { ApiError } from "@/lib/api";
import ComparePage from "@/pages/ComparePage";

// The page reads the picked objects through react-query.
const render = (ui: ReactNode) => rtlRender(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

describe("ComparePage", () => {
  beforeEach(() => {
    mockGet.mockReset();
    // /api/v1/objects answers with the objects in data.
    mockGet.mockImplementation((path: string) =>
      Promise.resolve(path.startsWith("/api/v1/objects/")
        ? { data: [{ metadata: { name: "api" } }, { metadata: { name: "worker" } }], summaries: {} }
        : { data: { kind: "Node", metadata: { name: "api" } } }),
    );
  });

  it("shows the slash-focus key on the primary picker search, not in its placeholder", () => {
    render(
      <MemoryRouter>
        <ComparePage />
      </MemoryRouter>,
    );

    const [primary, other] = screen.getAllByPlaceholderText("Filter by name…");
    expect(primary!.parentElement!.querySelector("kbd")).toHaveTextContent("/");
    expect(other!.parentElement!.querySelector("kbd")).toBeNull();
  });

  it("keeps explicit submit semantics while using the shared search input", async () => {
    const user = userEvent.setup();

    render(
      <MemoryRouter>
        <ComparePage />
      </MemoryRouter>,
    );

    const searchboxes = screen.getAllByRole("searchbox");
    await user.type(searchboxes[0]!, "api");
    fireEvent.click(screen.getAllByRole("button", { name: "Search resources" })[0]!);

    await waitFor(() => {
      expect(screen.getByText("api")).toBeInTheDocument();
      expect(screen.queryByText("worker")).not.toBeInTheDocument();
    });
  });

  it("lists a namespaced kind in the namespace and reads the picked object", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <ComparePage />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Search resources" })[0]!);
    expect(mockGet).toHaveBeenCalledWith("/api/v1/objects/apps/v1/deployments?namespace=default");
    await user.click(await screen.findByRole("button", { name: "worker" }));
    expect(mockGet).toHaveBeenLastCalledWith("/api/v1/namespaces/default/deployments/worker?group=apps", expect.anything());
  });

  it("lists a cluster-scoped kind without a namespace and reads it through /cluster", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <ComparePage />
      </MemoryRouter>,
    );

    await user.selectOptions(screen.getAllByRole("combobox", { name: "Resource kind" })[0]!, "node");
    expect(screen.queryAllByRole("textbox", { name: "Namespace" })).toHaveLength(1);
    fireEvent.click(screen.getAllByRole("button", { name: "Search resources" })[0]!);
    expect(mockGet).toHaveBeenCalledWith("/api/v1/objects/_core/v1/nodes");
    await user.click(await screen.findByRole("button", { name: "api" }));
    expect(mockGet).toHaveBeenLastCalledWith("/api/v1/cluster/nodes/api", expect.anything());
  });

  // A refusal and a search that found nothing both ended with nothing shown.
  it("says when the search was refused, and when it found nothing", async () => {
    const user = userEvent.setup();
    mockGet.mockRejectedValueOnce(new ApiError(403, "Forbidden", { error: "forbidden", message: "deployments.apps is forbidden" }));
    render(<MemoryRouter><ComparePage /></MemoryRouter>);
    const search = () => fireEvent.click(screen.getAllByRole("button", { name: "Search resources" })[0]!);
    search();
    expect(await screen.findByRole("alert")).toHaveTextContent("You may not list Deployments in default.");

    mockGet.mockResolvedValueOnce({ data: [] });
    search();
    expect(await screen.findByText("No Deployments in default.")).toHaveAttribute("role", "status");
    expect(screen.queryByRole("alert")).toBeNull();

    await user.type(screen.getAllByRole("searchbox")[0]!, "zzz");
    search();
    expect(await screen.findByText('No Deployments match "zzz" in default.')).toBeInTheDocument();
  });

  it("says why the picked object couldn't be read", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><ComparePage /></MemoryRouter>);
    fireEvent.click(screen.getAllByRole("button", { name: "Search resources" })[0]!);
    mockGet.mockRejectedValueOnce(new ApiError(404, "Not Found", { error: "not_found", message: "deployments.apps \"worker\" not found" }));
    await user.click(await screen.findByRole("button", { name: "worker" }));
    expect(await screen.findByRole("alert")).toHaveTextContent('deployments.apps "worker" not found');
  });

  // A reload, Back or a shared link keeps the comparison.
  it("keeps the two picks in the address and reads them from it", async () => {
    render(<MemoryRouter initialEntries={["/compare?left=deployment/default/api&right=node//n1"]}><ComparePage /></MemoryRouter>);
    expect(await screen.findByLabelText("left")).toHaveTextContent("kind: Node");
    expect(mockGet).toHaveBeenCalledWith("/api/v1/namespaces/default/deployments/api?group=apps", expect.anything());
    expect(mockGet).toHaveBeenCalledWith("/api/v1/cluster/nodes/n1", expect.anything());
    fireEvent.click(screen.getAllByRole("button", { name: "Clear selection" })[1]!);
    expect(within(screen.getAllByRole("heading", { level: 2 })[1]!.parentElement!).getByRole("button", { name: "Search resources" })).toBeInTheDocument();
  });

  it("diffs the two objects as YAML", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <ComparePage />
      </MemoryRouter>,
    );

    const search = screen.getAllByRole("button", { name: "Search resources" });
    fireEvent.click(search[0]!);
    await user.click(await screen.findByRole("button", { name: "api" }));
    fireEvent.click(search[1]!);
    await user.click(await screen.findByRole("button", { name: "worker" }));
    expect(await screen.findByLabelText("left")).toHaveTextContent("kind: Node metadata: name: api");
    expect(screen.getByLabelText("right")).toHaveTextContent("kind: Node");
  });
});
