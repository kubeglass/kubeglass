// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { LeaveGuardContext, type RegisterLeaveGuard } from "@/components/detail/leaveGuard";
import type * as ApiModule from "@/lib/api";
import { ApiError } from "@/lib/api";
import type * as UploadModule from "@/lib/pod-upload";
import type { UploadOptions, UploadTarget } from "@/lib/pod-upload";
import type { PodFileEntry } from "@/types/kubernetes";

import { PodFileBrowser } from "../PodFileBrowser";

const { listing, uploadPodFile, checkUpload, makePodDirectory, downloadPodFile, saveBlob, confirm, info, debugContainerFor } = vi.hoisted(() => ({
  listing: vi.fn(),
  uploadPodFile: vi.fn(),
  checkUpload: vi.fn(),
  makePodDirectory: vi.fn(),
  debugContainerFor: vi.fn(),
  downloadPodFile: vi.fn(),
  saveBlob: vi.fn(),
  confirm: vi.fn(),
  info: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, apiClient: { ...actual.apiClient, get: listing } };
});
vi.mock("@/lib/pod-upload", async (importOriginal) => ({
  ...(await importOriginal<typeof UploadModule>()),
  uploadPodFile,
  checkUpload,
  makePodDirectory,
}));
vi.mock("@/lib/terminal/debug-container", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  debugContainerFor,
}));
vi.mock("@/lib/pod-download", () => ({ downloadPodFile, saveBlob }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { info, error: vi.fn(), success: vi.fn(), apiError: vi.fn() } }));

const entry = (name: string, type: PodFileEntry["type"] = "file"): PodFileEntry => ({
  name, path: `/tmp/${name}`, type, size: 12, permissions: "-rw-r--r--", owner: "root", group: "root", modifiedAt: "2026-10-07T10:00:00Z",
});

function renderBrowser(canUpload = true, register: RegisterLeaveGuard | null = null, onUseContainer?: (c: string) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <LeaveGuardContext value={register}>
        <PodFileBrowser namespace="shop" podName="web-1" containerName="app" initialPath="/tmp" canUpload={canUpload} onUseContainer={onUseContainer} />
      </LeaveGuardContext>
    </QueryClientProvider>,
  );
}

/** The folder picker behind Upload folder. */
const folderInput = (container: HTMLElement) => container.querySelector<HTMLInputElement>("input[webkitdirectory]")!;

/** A file picked with the folder picker, at its path in the folder. */
function inFolder(path: string, content = "x"): File {
  const f = new File([content], path.slice(path.lastIndexOf("/") + 1));
  Object.defineProperty(f, "webkitRelativePath", { value: path });
  return f;
}

/** A folder as a drop gives it: entries read in batches. */
function folderEntry(name: string, children: Array<FileSystemEntry>): FileSystemDirectoryEntry {
  return {
    name, isDirectory: true, isFile: false,
    createReader: () => {
      let given = false;
      return { readEntries: (ok: (e: FileSystemEntry[]) => void) => { ok(given ? [] : children); given = true; } };
    },
  } as unknown as FileSystemDirectoryEntry;
}
function fileEntry(name: string): FileSystemFileEntry {
  return { name, isDirectory: false, isFile: true, file: (ok: (f: File) => void) => ok(new File(["x"], name)) } as unknown as FileSystemFileEntry;
}

/** The file input behind the Upload button. */
const fileInput = (container: HTMLElement) => container.querySelector<HTMLInputElement>('input[type="file"]')!;

/** An upload the test finishes: call progress, then resolve or reject. */
function pendingUpload() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  let options: UploadOptions = {};
  uploadPodFile.mockImplementationOnce((_target: UploadTarget, _file: File, o: UploadOptions) => {
    options = o;
    return new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
      o.signal?.addEventListener("abort", () => rej(new DOMException("canceled", "AbortError")));
    });
  });
  return { resolve: () => resolve(), reject: (e: unknown) => reject(e), progress: (n: number) => options.onProgress?.(n) };
}

describe("PodFileBrowser uploads", () => {
  beforeEach(() => {
    listing.mockResolvedValue({ data: [entry("notes.txt"), entry("cache", "directory")] });
    checkUpload.mockResolvedValue(undefined);
    confirm.mockResolvedValue(true);
  });

  it("offers no upload to a user who may not exec in the pod", async () => {
    const { container } = renderBrowser(false);
    await screen.findByText("notes.txt");
    expect(screen.queryByRole("button", { name: /Upload files/ })).toBeNull();
    expect(fileInput(container)).toBeNull();
    fireEvent.dragEnter(screen.getByRole("list", { name: "Contents of /tmp" }), { dataTransfer: { types: ["Files"] } });
    expect(screen.queryByText(/Drop files/)).toBeNull();
  });

  it("opens the file picker from the keyboard", async () => {
    const { container } = renderBrowser();
    await screen.findByText("notes.txt");
    const click = vi.spyOn(fileInput(container), "click");
    const button = screen.getByRole("button", { name: "Upload files to /tmp" });
    button.focus();
    await userEvent.keyboard("{Enter}");
    expect(click).toHaveBeenCalled();
  });

  it("uploads picked files one at a time into the directory shown, with progress, and reloads the listing", async () => {
    const first = pendingUpload();
    const second = pendingUpload();
    const { container } = renderBrowser();
    await screen.findByText("notes.txt");
    const a = new File(["0123456789"], "a.log");
    const b = new File(["xyz"], "b.log");
    fireEvent.change(fileInput(container), { target: { files: [a, b] } });

    await waitFor(() => expect(uploadPodFile).toHaveBeenCalledTimes(1));
    expect(uploadPodFile.mock.calls[0]![0]).toEqual({ namespace: "shop", pod: "web-1", container: "app", dir: "/tmp" });
    expect(uploadPodFile.mock.calls[0]![1]).toBe(a);
    expect(uploadPodFile.mock.calls[0]![2]).toMatchObject({ overwrite: false });
    const uploads = screen.getByRole("region", { name: "File transfers" });
    expect(within(uploads).getByRole("status")).toHaveTextContent("Uploading 2 files");
    act(() => first.progress(4));
    expect(within(uploads).getByText("4 B of 10 B")).toBeTruthy();
    expect(within(uploads).getByRole("progressbar", { name: "Uploading a.log" })).toHaveAttribute("aria-valuenow", "4");
    expect(within(uploads).getByText("Waiting")).toBeTruthy();

    const listed = listing.mock.calls.length;
    await act(async () => first.resolve());
    await waitFor(() => expect(uploadPodFile).toHaveBeenCalledTimes(2));
    expect(uploadPodFile.mock.calls[1]![1]).toBe(b);
    await act(async () => second.resolve());
    await waitFor(() => expect(within(uploads).getByRole("status")).toHaveTextContent("2 files uploaded"));
    expect(within(uploads).getAllByText("Uploaded to /tmp")).toHaveLength(2);
    expect(listing.mock.calls.length).toBeGreaterThan(listed);
  });

  it("shows a drop zone only while files are dragged, and uploads what is dropped", async () => {
    uploadPodFile.mockResolvedValue(undefined);
    renderBrowser();
    const list = await screen.findByRole("list", { name: "Contents of /tmp" });
    expect(screen.queryByText("Drop files to upload them to /tmp")).toBeNull();

    // Text dragged from the page is no upload.
    fireEvent.dragEnter(list, { dataTransfer: { types: ["text/plain"] } });
    expect(screen.queryByText("Drop files to upload them to /tmp")).toBeNull();

    const file = new File(["data"], "dropped.bin");
    fireEvent.dragEnter(list, { dataTransfer: { types: ["Files"] } });
    expect(screen.getByText("Drop files to upload them to /tmp")).toBeTruthy();
    fireEvent.drop(list, { dataTransfer: { types: ["Files"], files: [file], items: [] } });
    expect(screen.queryByText("Drop files to upload them to /tmp")).toBeNull();
    await waitFor(() => expect(uploadPodFile).toHaveBeenCalledWith(expect.objectContaining({ dir: "/tmp" }), file, expect.anything()));
  });

  const exists = (name: string) => new ApiError(409, "Conflict", { error: "already_exists", message: `${name} already exists in /tmp.` });

  it("asks before replacing a file the listing shows, then checks the replace with the server", async () => {
    uploadPodFile.mockResolvedValue(undefined);
    const { container } = renderBrowser();
    await screen.findByText("notes.txt");
    fireEvent.change(fileInput(container), { target: { files: [new File(["new"], "notes.txt")] } });
    await waitFor(() => expect(uploadPodFile).toHaveBeenCalled());
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: "Replace notes.txt?",
      description: "notes.txt already exists in /tmp. Uploading replaces it.",
      confirmLabel: "Replace",
    }));
    // Asked as a replace, the check doesn't answer 409, which the browser logs as an error.
    expect(checkUpload).toHaveBeenCalledWith({ namespace: "shop", pod: "web-1", container: "app", dir: "/tmp" }, "notes.txt", expect.objectContaining({ overwrite: true }));
    expect(uploadPodFile).toHaveBeenCalledTimes(1);
    expect(uploadPodFile.mock.calls[0]![2]).toMatchObject({ overwrite: true });
  });

  it("asks when the check says a file the listing didn't show is there", async () => {
    checkUpload.mockRejectedValueOnce(exists("fresh.txt"));
    uploadPodFile.mockResolvedValue(undefined);
    const { container } = renderBrowser();
    await screen.findByText("notes.txt");
    fireEvent.change(fileInput(container), { target: { files: [new File(["new"], "fresh.txt")] } });
    await waitFor(() => expect(uploadPodFile).toHaveBeenCalled());
    expect(checkUpload).toHaveBeenCalledWith(expect.anything(), "fresh.txt", expect.objectContaining({ overwrite: false }));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Replace fresh.txt?" }));
    expect(uploadPodFile.mock.calls[0]![2]).toMatchObject({ overwrite: true });
  });

  it("keeps the file when the replace is declined, without sending it", async () => {
    confirm.mockResolvedValue(false);
    const { container } = renderBrowser();
    await screen.findByText("notes.txt");
    fireEvent.change(fileInput(container), { target: { files: [new File(["new"], "notes.txt")] } });
    expect(await screen.findByText("Not replaced")).toBeTruthy();
    expect(uploadPodFile).not.toHaveBeenCalled();
  });

  it("asks when the file appears between the check and the upload", async () => {
    uploadPodFile.mockRejectedValueOnce(exists("new.txt")).mockResolvedValueOnce(undefined);
    const { container } = renderBrowser();
    await screen.findByText("notes.txt");
    fireEvent.change(fileInput(container), { target: { files: [new File(["x"], "new.txt")] } });
    await waitFor(() => expect(uploadPodFile).toHaveBeenCalledTimes(2));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(uploadPodFile.mock.calls[1]![2]).toMatchObject({ overwrite: true });
  });

  it("says why an upload can't go, before sending anything", async () => {
    checkUpload
      .mockRejectedValueOnce(new ApiError(422, "Unprocessable Entity", {
        error: "bad_request", message: "This container has no shell (for example a distroless image), so files can't be uploaded to it.",
      }))
      .mockRejectedValueOnce(new ApiError(409, "Conflict", { error: "conflict", message: "There is a directory named cache in /tmp. Rename the file to upload it." }))
      .mockRejectedValueOnce(new ApiError(403, "Forbidden", { error: "forbidden", message: "/tmp is on a read-only filesystem." }));
    const { container } = renderBrowser();
    await screen.findByText("notes.txt");
    const huge = new File(["x"], "huge.iso");
    Object.defineProperty(huge, "size", { value: 300 * 1024 * 1024 });
    fireEvent.change(fileInput(container), { target: { files: [new File(["x"], "a.txt"), huge, new File(["x"], "cache"), new File(["x"], "b.txt")] } });

    expect(await screen.findByText("This container has no shell (for example a distroless image), so files can't be uploaded to it.")).toBeTruthy();
    expect(await screen.findByText(/This file is larger than 256 MiB/)).toBeTruthy();
    expect(await screen.findByText("There is a directory named cache in /tmp. Rename the file to upload it.")).toBeTruthy();
    expect(await screen.findByText("/tmp is on a read-only filesystem.")).toBeTruthy();
    expect(uploadPodFile).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("4 uploads failed");
  });

  it("downloads with the tab's headers and saves the file once it is whole", async () => {
    const blob = new Blob(["hello"]);
    downloadPodFile.mockImplementation(async (_t: unknown, _p: string, o: { onProgress?: (n: number) => void }) => {
      o.onProgress?.(5);
      return blob;
    });
    renderBrowser();
    await screen.findByText("notes.txt");
    fireEvent.click(screen.getByRole("button", { name: "Download notes.txt" }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledWith(blob, "notes.txt"));
    expect(downloadPodFile).toHaveBeenCalledWith({ namespace: "shop", pod: "web-1", container: "app" }, "/tmp/notes.txt", expect.objectContaining({ archive: false }));
    expect(await screen.findByText("Downloaded")).toBeTruthy();
    expect(screen.getByRole("status")).toHaveTextContent("1 file downloaded");
  });

  it("says why a download failed", async () => {
    downloadPodFile.mockRejectedValue(new ApiError(403, "Forbidden", { error: "forbidden", message: "The container user cannot read that path." }));
    renderBrowser();
    await screen.findByText("notes.txt");
    fireEvent.click(screen.getByRole("button", { name: "Download notes.txt" }));
    expect(await screen.findByText("The container user cannot read that path.")).toBeTruthy();
    expect(saveBlob).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("1 download failed");
  });

  it("cancels an upload", async () => {
    pendingUpload();
    const { container } = renderBrowser();
    await screen.findByText("notes.txt");
    fireEvent.change(fileInput(container), { target: { files: [new File(["x"], "slow.bin")] } });
    await waitFor(() => expect(uploadPodFile).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Cancel the upload of slow.bin" }));
    expect(await screen.findByText("Canceled")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove slow.bin from the list" }));
    expect(screen.queryByRole("region", { name: "File transfers" })).toBeNull();
  });

  it("has the page ask before it is left while a transfer runs", async () => {
    const upload = pendingUpload();
    const register = vi.fn<RegisterLeaveGuard>();
    const { container } = renderBrowser(true, register);
    await screen.findByText("notes.txt");
    fireEvent.change(fileInput(container), { target: { files: [new File(["x"], "slow.bin")] } });
    await waitFor(() => expect(register).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      tab: "shell", views: ["files"], part: "app",
      ask: expect.objectContaining({ title: "Cancel the transfer?", confirmLabel: "Leave and cancel" }),
    })));
    const id = register.mock.calls[0]![0];
    await act(async () => upload.resolve());
    await waitFor(() => expect(register).toHaveBeenLastCalledWith(id, null));
  });

  it("says the transfers were canceled when the view goes with them", async () => {
    pendingUpload();
    const { container, unmount } = renderBrowser();
    await screen.findByText("notes.txt");
    fireEvent.change(fileInput(container), { target: { files: [new File(["x"], "slow.bin")] } });
    await waitFor(() => expect(uploadPodFile).toHaveBeenCalled());
    unmount();
    expect(info).toHaveBeenCalledWith("A file transfer was canceled when you left the Files view.");
  });

  it("uploads a picked folder, making its folders first", async () => {
    uploadPodFile.mockResolvedValue(undefined);
    makePodDirectory.mockResolvedValue(undefined);
    const { container } = renderBrowser();
    await screen.findByText("notes.txt");
    fireEvent.change(folderInput(container), { target: { files: [inFolder("site/index.html"), inFolder("site/css/a.css")] } });
    await waitFor(() => expect(uploadPodFile).toHaveBeenCalledTimes(2));
    expect(makePodDirectory).toHaveBeenCalledWith({ namespace: "shop", pod: "web-1", container: "app" }, "/tmp/site", expect.anything());
    expect(makePodDirectory).toHaveBeenCalledWith(expect.anything(), "/tmp/site/css", expect.anything());
    expect(uploadPodFile.mock.calls.map((c) => (c[0] as UploadTarget).dir)).toEqual(["/tmp/site", "/tmp/site/css"]);
    expect(confirm).not.toHaveBeenCalled();
    expect(await screen.findByText("site/css/a.css")).toBeTruthy();
  });

  it("asks once before a folder upload goes into a folder that is there, and replaces its files", async () => {
    uploadPodFile.mockResolvedValue(undefined);
    makePodDirectory.mockResolvedValue(undefined);
    const { container } = renderBrowser();
    await screen.findByText("notes.txt");
    fireEvent.change(folderInput(container), { target: { files: [inFolder("cache/a.bin"), inFolder("cache/b.bin")] } });
    await waitFor(() => expect(uploadPodFile).toHaveBeenCalledTimes(2));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Upload into the folder cache?", confirmLabel: "Upload and replace" }));
    expect(uploadPodFile.mock.calls.every((c) => (c[2] as UploadOptions).overwrite)).toBe(true);
  });

  it("uploads a dropped folder, its empty folders too, from anywhere on the view", async () => {
    uploadPodFile.mockResolvedValue(undefined);
    makePodDirectory.mockResolvedValue(undefined);
    renderBrowser();
    await screen.findByText("notes.txt");
    const folder = folderEntry("logs", [fileEntry("today.log"), folderEntry("old", [])]);
    const item = { kind: "file", webkitGetAsEntry: () => folder, getAsFile: () => null };
    // The breadcrumbs, outside the listing.
    const crumbs = screen.getByRole("navigation", { name: "Folder path" });
    fireEvent.dragEnter(crumbs, { dataTransfer: { types: ["Files"] } });
    expect(screen.getByText("Drop files to upload them to /tmp")).toBeTruthy();
    fireEvent.drop(crumbs, { dataTransfer: { types: ["Files"], files: [], items: [item] } });
    await waitFor(() => expect(uploadPodFile).toHaveBeenCalledTimes(1));
    expect((uploadPodFile.mock.calls[0]![0] as UploadTarget).dir).toBe("/tmp/logs");
    await waitFor(() => expect(makePodDirectory).toHaveBeenCalledWith(expect.anything(), "/tmp/logs/old", expect.anything()));
    expect(await screen.findByText("Folder made")).toBeTruthy();
  });

  it("keeps a file dragged elsewhere on the page from opening in the tab", async () => {
    renderBrowser();
    await screen.findByText("notes.txt");
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { types: ["Files"], dropEffect: "copy" } });
    document.body.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
  });

  it("downloads a folder as an archive", async () => {
    downloadPodFile.mockResolvedValue(new Blob(["tar"]));
    renderBrowser();
    await screen.findByText("notes.txt");
    fireEvent.click(screen.getByRole("button", { name: "Download cache as a .tar archive" }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledWith(expect.any(Blob), "cache.tar"));
    expect(downloadPodFile).toHaveBeenCalledWith(expect.anything(), "/tmp/cache", expect.objectContaining({ archive: true }));
  });

  it("puts the focus on Upload when the transfers list is cleared", async () => {
    uploadPodFile.mockResolvedValue(undefined);
    const { container } = renderBrowser();
    await screen.findByText("notes.txt");
    fireEvent.change(fileInput(container), { target: { files: [new File(["x"], "a.txt")] } });
    fireEvent.click(await screen.findByRole("button", { name: "Clear" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Upload files to /tmp" })).toHaveFocus());
  });

  // A folder of more entries than the server lists looked complete.
  it("says when it shows only the first entries of a folder", async () => {
    listing.mockResolvedValue({ data: [entry("notes.txt"), entry("cache", "directory")], meta: { total: 2505 } });
    renderBrowser();
    expect(await screen.findByText("Showing the first 2 of 2,505 entries, by name. To see the rest, use kubectl exec.")).toBeInTheDocument();
    expect(screen.getByText("2,505 items")).toBeInTheDocument();
  });

  // A listing that ran out of time takes as long again: it isn't asked twice more behind the user's back.
  it("doesn't ask again by itself when the container ran out of time", async () => {
    listing.mockRejectedValue(new ApiError(504, "Gateway Timeout", { error: "timeout", message: "The container took longer than 20 seconds to answer, so KubeGlass stopped waiting." }));
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <PodFileBrowser namespace="shop" podName="web-1" containerName="app" initialPath="/tmp" canUpload={false} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/took longer than 20 seconds/)).toBeInTheDocument();
    expect(listing).toHaveBeenCalledTimes(1);
  });

  it("offers a debug container for an image without a shell, and no upload or retry", async () => {
    listing.mockRejectedValue(new ApiError(422, "Unprocessable Entity", { error: "bad_request", message: "This container has no shell or core utilities (for example a distroless image), so its files cannot be browsed." }));
    debugContainerFor.mockResolvedValue("debugger-abc12");
    const onUseContainer = vi.fn();
    renderBrowser(true, null, onUseContainer);
    expect(await screen.findByText(/This container has no shell or core utilities/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Upload files/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Debug container" }));
    await waitFor(() => expect(onUseContainer).toHaveBeenCalledWith("debugger-abc12"));
    expect(debugContainerFor).toHaveBeenCalledWith("shop", "web-1", "app", expect.anything(), undefined, expect.anything());
  });
});
