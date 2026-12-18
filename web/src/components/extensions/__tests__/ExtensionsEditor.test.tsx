// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => {
  const file: Record<string, unknown> = { path: "/home/me/.kubeglass/extensions.yaml", found: true, content: "aliases:\n  dp: deployments\n", hash: "h1", canSave: true, canImport: true, inCluster: false };
  return { file, put: vi.fn(), validate: vi.fn() };
});

vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<object>()),
  isDemoMode: () => false,
  apiClient: {
    get: vi.fn(async (path: string) => {
      if (path === "/api/v1/extensions/file") return { data: server.file };
      if (path === "/api/v1/extensions") return { data: { path: "", found: true } };
      if (path === "/api/v1/extensions/k9s") {
        return {
          data: {
            dir: "/home/me/.config/k9s", looked: ["/home/me/.config/k9s"],
            files: [{ name: "plugins.yaml", path: "", found: true }, { name: "hotkeys.yaml", path: "", found: false }, { name: "aliases.yaml", path: "", found: true }],
            entries: [
              { source: "plugins.yaml", name: "fred", status: "maps", result: "actions:\n  - name: Pod logs\n" },
              { source: "plugins.yaml", name: "stern", status: "skipped", notes: ["KubeGlass has no placeholder for $FILTER"] },
              { source: "aliases.yaml", name: "dp", status: "exists", notes: ["the extensions file has this alias already"] },
            ],
            content: "aliases:\n  dp: deployments\nactions:\n  - name: Pod logs\n", baseHash: "h1",
          },
        };
      }
      return undefined;
    }),
    post: vi.fn(async (_path: string, body: { content: string }) => ({ data: server.validate(body.content) })),
    put: vi.fn(async (_path: string, body: unknown) => ({ data: server.put(body) })),
  },
}));
// Monaco doesn't run in jsdom; a text area stands in for it.
vi.mock("@/components/editor/lazyMonaco", () => ({
  MonacoEditor: ({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: { ariaLabel: string; readOnly: boolean } }) => (
    <textarea aria-label={options.ariaLabel} value={value} readOnly={options.readOnly} onChange={(e) => onChange(e.target.value)} />
  ),
}));

import { ExtensionsEditor, scrollParent } from "@/components/extensions/ExtensionsEditor";

const renderEditor = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><ExtensionsEditor /></MemoryRouter></QueryClientProvider>);

const realObserver = globalThis.IntersectionObserver;
beforeEach(() => {
  // The editor loads once it comes near the screen; here it is there at once.
  globalThis.IntersectionObserver = class {
    constructor(private cb: IntersectionObserverCallback) {}
    observe() { this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
    disconnect() {}
    unobserve() {}
    takeRecords() { return []; }
  } as unknown as typeof IntersectionObserver;
  server.validate.mockImplementation((content: string) => content.includes("actoins")
    ? { problems: [{ text: 'unknown key "actoins"', line: 3 }], file: {} }
    : content.includes("Shift-F")
      ? { problems: [], file: { actions: [{ name: "Forward", kinds: ["Pod"], command: "x", key: "Shift-F" }] } }
      : { problems: [], file: { aliases: { dp: "deployments" }, links: [{ label: "Argo CD", url: "https://argocd.example.com" }] } });
  server.put.mockImplementation((body: { content: string }) => ({ loaded: { path: "", found: true }, hash: "h2", backup: body.content ? "/home/me/.kubeglass/extensions.yaml.20261006T090000Z.bak" : undefined }));
});
afterEach(() => {
  globalThis.IntersectionObserver = realObserver;
  server.put.mockReset();
  server.validate.mockReset();
  server.file = { ...server.file, canSave: true, saveBlocked: undefined, canImport: true };
});

describe("ExtensionsEditor", () => {
  it("shows the file, what it adds, and saves an edit with its version", async () => {
    renderEditor();
    const editor = await screen.findByRole("textbox", { name: "Extensions file, YAML" });
    expect(editor).toHaveValue("aliases:\n  dp: deployments\n");
    expect(await screen.findByText("No mistakes")).toBeInTheDocument();
    expect(screen.getByText("Argo CD")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    fireEvent.change(editor, { target: { value: "aliases:\n  dp: deployments\n  po: pods\n" } });
    expect(await screen.findByText("No mistakes · not saved yet")).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save" });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() => expect(server.put).toHaveBeenCalledWith({ content: "aliases:\n  dp: deployments\n  po: pods\n", baseHash: "h1", force: false }));
  });

  it("marks mistakes on their lines and won't save them", async () => {
    renderEditor();
    const editor = await screen.findByRole("textbox", { name: "Extensions file, YAML" });
    expect(await screen.findByText("Argo CD")).toBeInTheDocument();
    fireEvent.change(editor, { target: { value: "aliases:\n  dp: deployments\nactoins: []\n" } });
    expect(await screen.findByText("1 mistake")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Line 3: unknown key "actoins"/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    // The preview keeps what it read before the mistake, and says so.
    expect(screen.getByText(/shows the file as it last read it/)).toBeInTheDocument();
    expect(screen.getByText("Argo CD")).toBeInTheDocument();
  });

  it("says when a key won't work", async () => {
    renderEditor();
    const editor = await screen.findByRole("textbox", { name: "Extensions file, YAML" });
    fireEvent.change(editor, { target: { value: "actions:\n  - name: Forward\n    kinds: [Pod]\n    command: x\n    key: Shift-F\n" } });
    expect(await screen.findByText("1 key won't always work")).toBeInTheDocument();
    expect(screen.getByText(/Forward: taken first by Forward a port of a pod, a Service, or a workload's ready pod/)).toBeInTheDocument();
  });

  it("is read-only for someone who isn't an admin", async () => {
    server.file = { ...server.file, canSave: false, saveBlocked: "admin", canImport: false };
    renderEditor();
    expect(await screen.findByText("Only KubeGlass admins can save this file.")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Extensions file, YAML" })).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Import from k9s" })).toBeNull();
  });

  it("imports from k9s after showing what maps", async () => {
    renderEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Import from k9s" }));
    const dialog = await screen.findByRole("dialog", { name: "Import from k9s" });
    expect(await within(dialog).findByText("/home/me/.config/k9s")).toBeInTheDocument();
    expect(within(dialog).getByText("1 maps as it is")).toBeInTheDocument();
    expect(within(dialog).getByText("1 doesn't map")).toBeInTheDocument();
    expect(within(dialog).getByText("1 is in the file already")).toBeInTheDocument();
    expect(within(dialog).getByText("KubeGlass has no placeholder for $FILTER")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add 1 entry" }));
    await waitFor(() => expect(server.put).toHaveBeenCalledWith({ content: "aliases:\n  dp: deployments\nactions:\n  - name: Pod logs\n", baseHash: "h1" }));
  });
});

describe("scrollParent", () => {
  it("finds the ancestor that scrolls, so the editor loads before it reaches the screen", () => {
    const main = document.createElement("main");
    main.style.overflowY = "auto";
    const section = document.createElement("section");
    const editor = document.createElement("div");
    section.append(editor);
    main.append(section);
    document.body.append(main);
    expect(scrollParent(editor)).toBe(main);
    main.style.overflowY = "visible";
    expect(scrollParent(editor)).toBeNull();
    main.remove();
  });
});
