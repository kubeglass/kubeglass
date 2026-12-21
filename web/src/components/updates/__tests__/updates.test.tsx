// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UpdateStatus } from "@/hooks/settings/useUpdates";
import type * as DemoModeModule from "@/lib/demoMode";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  copy: vi.fn((_text: string) => Promise.resolve()),
  whoami: { value: { user: "admin", isAdmin: true } },
  demo: { value: false },
}));

vi.mock("@/lib/api", () => ({ apiClient: { get: mocks.get, post: mocks.post } }));
vi.mock("@/lib/clipboard", () => ({ writeClipboard: mocks.copy }));
vi.mock("@/lib/demoMode", async (importOriginal) => ({ ...(await importOriginal<typeof DemoModeModule>()), isDemoMode: () => mocks.demo.value }));
vi.mock("@/hooks/security/usePermissions", () => ({ useWhoAmI: () => ({ data: mocks.whoami.value }) }));

import { updateSummary } from "../update-text";
import { UpdateBanner } from "../UpdateBanner";
import { UpdateDialog, UpdateDialogHost } from "../UpdateDialog";

const DOCS = "https://kubeglass.com/docs/getting-started/installation/#upgrading";

function status(over: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    enabled: true,
    release: true,
    current: "1.0.1",
    latest: "1.1.0",
    available: true,
    publishedAt: "2027-01-05T10:00:00Z",
    notesUrl: "https://github.com/kubeglass/kubeglass/releases/tag/v1.1.0",
    checkedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    install: { method: "homebrew", commands: ["brew upgrade kubeglass/tap/kubeglass"], docsUrl: DOCS },
    ...over,
  };
}

function renderShell(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(
    <QueryClientProvider client={client}>
      <UpdateBanner />
      <UpdateDialogHost />
    </QueryClientProvider>,
  );
  return client;
}

beforeEach(() => {
  mocks.whoami.value = { user: "admin", isAdmin: true };
  mocks.demo.value = false;
  mocks.get.mockResolvedValue({ data: status() });
});

afterEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

describe("the update notice", () => {
  // The whole path: the server knows of a newer release, the admin sees it, opens the steps and copies the command.
  it("tells an admin a newer release is out, and gives the command for this install to copy", async () => {
    renderShell();
    expect(await screen.findByText("KubeGlass 1.1.0 is out.")).toBeInTheDocument();
    expect(screen.getByText("You have 1.0.1.")).toBeInTheDocument();
    expect(mocks.get).toHaveBeenCalledWith("/api/v1/updates", expect.anything());

    fireEvent.click(screen.getByRole("button", { name: "How to update" }));
    const dialog = await screen.findByRole("dialog", { name: "Update to KubeGlass 1.1.0" });
    expect(dialog).toHaveTextContent("KubeGlass was installed with Homebrew. Run:");
    expect(dialog).toHaveTextContent(/You have 1\.0\.1\. 1\.1\.0 came out on Jan 5, 2027\./);
    expect(within(dialog).getByText("brew upgrade kubeglass/tap/kubeglass")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("Then restart KubeGlass.");
    expect(within(dialog).getByRole("link", { name: /What's new in 1\.1\.0/ })).toHaveAttribute("href", "https://github.com/kubeglass/kubeglass/releases/tag/v1.1.0");
    expect(within(dialog).getByRole("link", { name: /Upgrade guide/ })).toHaveAttribute("href", DOCS);

    fireEvent.click(within(dialog).getByRole("button", { name: "Copy brew upgrade kubeglass/tap/kubeglass" }));
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith("brew upgrade kubeglass/tap/kubeglass"));
    expect(await within(dialog).findByRole("button", { name: "Copy brew upgrade kubeglass/tap/kubeglass" })).toHaveTextContent("Copied");

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  // The server refuses anyone else, and they couldn't update it anyway.
  it("asks nothing and shows nothing for someone who isn't an admin", async () => {
    mocks.whoami.value = { user: "bob", isAdmin: false };
    renderShell();
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(mocks.get).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("asks nothing in the demo, whose user is an admin", async () => {
    mocks.demo.value = true;
    renderShell();
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("shows nothing when this is the newest release", async () => {
    mocks.get.mockResolvedValue({ data: status({ latest: "1.0.1", available: false }) });
    renderShell();
    await waitFor(() => expect(mocks.get).toHaveBeenCalled());
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(screen.queryByText(/is out/)).not.toBeInTheDocument();
  });

  it("stays hidden until the next release once hidden", async () => {
    const client = renderShell();
    fireEvent.click(await screen.findByRole("button", { name: "Hide until the next release" }));
    expect(screen.queryByText("KubeGlass 1.1.0 is out.")).not.toBeInTheDocument();
    expect(localStorage.getItem("kubeglass-update-hidden")).toBe("1.1.0");

    // Another visit: still hidden for 1.1.0.
    document.body.innerHTML = "";
    renderShell();
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(screen.queryByText("KubeGlass 1.1.0 is out.")).not.toBeInTheDocument();

    // A newer release shows again.
    act(() => {
      client.setQueryData(["updates"], status({ latest: "1.2.0" }));
    });
    document.body.innerHTML = "";
    renderShell(client);
    expect(await screen.findByText("KubeGlass 1.2.0 is out.")).toBeInTheDocument();
  });

  // Turning checks off while the dialog is open closes it, and it doesn't come back by itself when they're on again.
  it("closes for good when the release is no longer offered", async () => {
    const client = renderShell();
    fireEvent.click(await screen.findByRole("button", { name: "How to update" }));
    await screen.findByRole("dialog");
    act(() => {
      client.setQueryData(["updates"], status({ enabled: false, available: false }));
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    act(() => {
      client.setQueryData(["updates"], status());
    });
    await screen.findByText("KubeGlass 1.1.0 is out.");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("UpdateDialog", () => {
  const show = (over: Partial<UpdateStatus>) => render(<UpdateDialog status={status(over)} onClose={() => {}} />);

  it("upgrades a Helm release in place, keeping its values", () => {
    const cmd = "helm upgrade kubeglass oci://ghcr.io/kubeglass/charts/kubeglass --namespace tools --version 1.1.0 --reset-then-reuse-values";
    show({ install: { method: "helm", commands: [cmd], docsUrl: DOCS } });
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("KubeGlass runs from its Helm chart. Upgrade the release, keeping your values:");
    expect(within(dialog).getByText(cmd)).toBeInTheDocument();
    expect(dialog).toHaveTextContent("Kubernetes rolls out the new version, and this page reconnects when it's up.");
  });

  it("gives a container the pull and the pinned image", () => {
    show({ install: { method: "docker", commands: ["docker pull ghcr.io/kubeglass/kubeglass:latest"], image: "ghcr.io/kubeglass/kubeglass:1.1.0", docsUrl: DOCS } });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("docker pull ghcr.io/kubeglass/kubeglass:latest")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("or pin this release as ghcr.io/kubeglass/kubeglass:1.1.0");
  });

  it("gives a Deployment the image to set", () => {
    show({ install: { method: "kubernetes", image: "ghcr.io/kubeglass/kubeglass:1.1.0", docsUrl: DOCS } });
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Set its Deployment's image to:");
    expect(within(dialog).getByRole("button", { name: "Copy ghcr.io/kubeglass/kubeglass:1.1.0" })).toBeInTheDocument();
  });

  it("downloads and installs a package, one command at a time", () => {
    const url = "https://github.com/kubeglass/kubeglass/releases/download/v1.1.0/kubeglass_1.1.0_linux_amd64.deb";
    show({ install: { method: "deb", commands: [`curl -fLO ${url}`, "sudo apt install ./kubeglass_1.1.0_linux_amd64.deb"], file: "kubeglass_1.1.0_linux_amd64.deb", downloadUrl: url, docsUrl: DOCS } });
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("KubeGlass was installed from the .deb package. Download the new one and install it:");
    const commands = within(dialog).getAllByRole("button", { name: /^Copy / });
    expect(commands.map((b) => b.getAttribute("aria-label"))).toEqual([`Copy curl -fLO ${url}`, "Copy sudo apt install ./kubeglass_1.1.0_linux_amd64.deb"]);
  });

  it("links a binary's file for this system", () => {
    const url = "https://github.com/kubeglass/kubeglass/releases/download/v1.1.0/kubeglass_1.1.0_darwin_arm64.tar.gz";
    show({ install: { method: "binary", file: "kubeglass_1.1.0_darwin_arm64.tar.gz", downloadUrl: url, docsUrl: DOCS } });
    expect(screen.getByRole("dialog")).toHaveTextContent("Download the new release for this computer, unpack it, and replace the kubeglass you run with the one inside:");
    expect(screen.getByRole("link", { name: "Download kubeglass_1.1.0_darwin_arm64.tar.gz" })).toHaveAttribute("href", url);
  });

  it("sends to the upgrade guide when the release has no file for this system", () => {
    show({ install: { method: "binary", docsUrl: DOCS } });
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("This release has no file for this system. The upgrade guide lists the other ways to update.");
    expect(within(dialog).queryByRole("button", { name: /^Copy / })).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Then restart KubeGlass.")).not.toBeInTheDocument();
  });

  it("leaves out the date when GitHub gave none", () => {
    show({ publishedAt: undefined });
    expect(screen.getByRole("dialog")).toHaveTextContent("You have 1.0.1.");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("came out");
  });
});

describe("updateSummary", () => {
  it.each<[string, Partial<UpdateStatus>, string]>([
    ["a build that isn't a release", { release: false, current: "1.1.0-dev" }, "This build (1.1.0-dev) isn't a release, so it doesn't check for updates."],
    ["checks turned off", { enabled: false, available: false }, "Checks are off. Turn on Check for updates under Server to have them."],
    ["a newer release", {}, "KubeGlass 1.1.0 is out. Checked 5m ago."],
    ["the newest release", { latest: "1.0.1", available: false }, "You have the newest release. Checked 5m ago."],
    ["GitHub out of reach", { latest: undefined, available: false, error: "unreachable" }, "Couldn't reach GitHub. Last tried 5m ago; KubeGlass tries again in an hour."],
    ["an answer it couldn't use", { latest: "1.0.1", available: false, error: "bad_response" }, "GitHub's answer couldn't be read. Last tried 5m ago; KubeGlass tries again in an hour."],
    ["no check yet", { latest: undefined, available: false, checkedAt: undefined }, "Not checked yet."],
  ])("says so for %s", (_name, over, text) => {
    expect(updateSummary(status(over))).toBe(text);
  });

  // A failed check after a good one still knows of the newer release, and
  // says the last try failed rather than "Checked 5m ago".
  it.each<[UpdateStatus["error"], string]>([
    ["unreachable", "KubeGlass 1.1.0 is out. Couldn't reach GitHub. Last tried 5m ago; KubeGlass tries again in an hour."],
    ["status", "KubeGlass 1.1.0 is out. GitHub's answer couldn't be read. Last tried 5m ago; KubeGlass tries again in an hour."],
  ])("names a known newer release and the failed check (%s)", (error, text) => {
    expect(updateSummary(status({ error }))).toBe(text);
  });
});
