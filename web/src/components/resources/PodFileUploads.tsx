// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * File transfers for the Files view. Uploads queue and go one at a time
 * into the directory they were dropped on or picked for; each is checked
 * by the server first, so a refusal (no shell, a read-only directory, a
 * file that is there, which then asks before it is replaced) comes before
 * the file is sent. Downloads go with the tab's headers and are saved once
 * they have arrived. Every transfer is listed with its progress, a cancel
 * button and, when it fails, why.
 */
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Ban, CheckCircle2, Clock, Download, Loader2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { confirm } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { useLatest } from "@/hooks/useLatest";
import { t } from "@/i18n";
import { ApiError } from "@/lib/api";
import { downloadPodFile, saveBlob } from "@/lib/pod-download";
import { checkUpload, makePodDirectory, MAX_UPLOAD_BYTES, uploadPodFile } from "@/lib/pod-upload";
import { holdUnload } from "@/lib/unload-guard";
import { cn, formatBytes } from "@/lib/utils";
import type { PodFileEntry } from "@/types/kubernetes";

export type UploadStatus = "waiting" | "uploading" | "downloading" | "done" | "failed" | "canceled" | "kept";

export interface UploadItem {
  id: number;
  direction: "upload" | "download";
  /** The file's name, or its path in an uploaded folder; a folder's ends in "/". */
  name: string;
  /** Bytes; 0 when unknown, as for a directory's archive. */
  size: number;
  /** The directory it goes to or comes from. */
  dir: string;
  status: UploadStatus;
  /** Bytes sent or received so far. */
  loaded: number;
  error?: string;
}

/** A file to upload, or a folder of an uploaded folder to make (an empty one). */
type Job = { id: number; dir: string } & (
  | {
    file: File;
    /** Replace a file of the name: asked once for an uploaded folder that is there. */
    overwrite?: boolean;
    /** dir is a folder of an uploaded folder, which may not be there yet. */
    makeDir?: boolean;
  }
  | { file?: undefined }
);

/** A file in a folder that was picked or dropped, by its path from there ("site/css/a.css"). */
export interface TreeFile {
  file: File;
  path: string;
}

/** What a folder upload holds: its files, and its folders that hold none, by their paths. */
export interface FolderTree {
  files: TreeFile[];
  dirs: string[];
}

/** The container the Files view shows. */
export interface FilesContainer {
  namespace: string;
  pod: string;
  container: string;
}

/** The key of a directory's listing in the Files view. */
export function podFilesKey(c: FilesContainer, dir: string) {
  return ["pod-files", c.namespace, c.pod, c.container, dir] as const;
}

/** A directory's listing: its first entries (the server lists at most 2,000), and how many it holds. */
export interface PodFilesListing {
  entries: PodFileEntry[];
  total: number;
}

function isAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === "AbortError";
}

/** A folder of an uploaded folder, made on its own (it holds no files). */
const isFolder = (i: UploadItem) => i.direction === "upload" && i.name.endsWith("/");

const isRunning = (i: UploadItem) => i.status === "waiting" || i.status === "uploading" || i.status === "downloading";

/** Why a transfer failed, in the server's words when it gave some. */
function failureText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.serverMessage) return e.serverMessage;
    return t("podFiles.upload.failedStatus", { status: String(e.status) });
  }
  return e instanceof Error ? e.message : String(e);
}

function isExisting(e: unknown): boolean {
  return e instanceof ApiError && e.status === 409 && e.errorCode === "already_exists";
}

function confirmReplace(name: string, dir: string): Promise<boolean> {
  return confirm({
    title: t("podFiles.upload.replaceTitle", { name }),
    description: t("podFiles.upload.replaceBody", { name, dir }),
    confirmLabel: t("podFiles.upload.replace"),
    variant: "warning",
    guard: {},
  });
}

/**
 * The transfers of one container. add() queues files for a directory;
 * they go one at a time, and each directory's listing reloads when a file
 * lands in it. download() fetches an entry and saves it. Leaving the view
 * cancels what hasn't finished, and says so (the page asks first).
 */
export function usePodFileUploads(target: FilesContainer) {
  const queryClient = useQueryClient();
  const [items, setItems] = useState<UploadItem[]>([]);
  const queue = useRef<Job[]>([]);
  const running = useRef(false);
  const nextId = useRef(1);
  const controllers = useRef(new Map<number, AbortController>());
  const targetRef = useLatest(target);

  const update = useCallback((id: number, patch: Partial<UploadItem>) => {
    setItems((prev) => prev.map((i) => (i.id === id ? { ...i, ...patch } : i)));
  }, []);

  /** Whether to go on and replace name in dir; marks the item kept when not. */
  const askReplace = useCallback(async (id: number, name: string, dir: string) => {
    update(id, { status: "waiting" });
    const ok = await confirmReplace(name, dir);
    if (!ok) update(id, { status: "kept" });
    return ok;
  }, [update]);

  /** The listing of dir the view has, if it has one. */
  const listed = useCallback((dir: string) => queryClient.getQueryData<PodFilesListing>(podFilesKey(targetRef.current, dir))?.entries, [queryClient, targetRef]);

  // The folders of folder uploads made so far, so each is made once.
  const made = useRef(new Set<string>());
  const makeDir = useCallback(async (dir: string, signal: AbortSignal) => {
    if (made.current.has(dir)) return;
    await makePodDirectory(targetRef.current, dir, { signal });
    for (let d = dir; d && d !== "/" && !made.current.has(d); d = parentDir(d)) made.current.add(d);
  }, [targetRef]);

  const uploadOne = useCallback(async (job: Job) => {
    const { id, dir } = job;
    const c = targetRef.current;
    if (job.file && job.file.size > MAX_UPLOAD_BYTES) {
      update(id, { status: "failed", error: t("podFiles.upload.tooLarge", { max: formatBytes(MAX_UPLOAD_BYTES) }) });
      return;
    }
    const controller = new AbortController();
    controllers.current.set(id, controller);
    const to = { ...c, dir };
    try {
      if (!job.file) {
        update(id, { status: "uploading" });
        await makeDir(dir, controller.signal);
        update(id, { status: "done" });
        void queryClient.invalidateQueries({ queryKey: podFilesKey(c, parentDir(dir)) });
        return;
      }
      const { file } = job;
      if (job.makeDir) await makeDir(dir, controller.signal);
      let overwrite = !!job.overwrite;
      // The listing shown has the file: asked now, the check doesn't answer
      // that it is there (a 409, which the browser logs as an error).
      if (!overwrite && listed(dir)?.some((e) => e.name === file.name && e.type !== "directory")) {
        if (!(await askReplace(id, file.name, dir))) return;
        overwrite = true;
      }
      // The server says first whether the file can go there.
      try {
        await checkUpload(to, file.name, { overwrite, signal: controller.signal });
      } catch (e) {
        if (overwrite || !isExisting(e)) throw e;
        if (!(await askReplace(id, file.name, dir))) return;
        overwrite = true;
      }
      const send = (replace: boolean) => {
        update(id, { status: "uploading", loaded: 0 });
        return uploadPodFile(to, file, { overwrite: replace, signal: controller.signal, onProgress: (loaded) => update(id, { loaded }) });
      };
      try {
        await send(overwrite);
      } catch (e) {
        // The file appeared between the check and the upload.
        if (overwrite || !isExisting(e)) throw e;
        if (!(await askReplace(id, file.name, dir))) return;
        await send(true);
      }
      update(id, { status: "done", loaded: file.size });
      void queryClient.invalidateQueries({ queryKey: podFilesKey(c, dir) });
      // A new folder shows in the listing of the one it is in.
      if (job.makeDir) void queryClient.invalidateQueries({ queryKey: podFilesKey(c, parentDir(dir)) });
    } catch (e) {
      update(id, isAbort(e) ? { status: "canceled" } : { status: "failed", error: failureText(e) });
    } finally {
      controllers.current.delete(id);
    }
  }, [queryClient, targetRef, update, askReplace, listed, makeDir]);

  const run = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      for (let job = queue.current.shift(); job; job = queue.current.shift()) await uploadOne(job);
    } finally {
      running.current = false;
      // Made again next time: someone may have removed one meanwhile.
      made.current.clear();
    }
  }, [uploadOne]);

  /** Queues files for dir. */
  const add = useCallback((files: readonly File[], dir: string) => {
    const added: UploadItem[] = [];
    for (const file of files) {
      const id = nextId.current++;
      added.push({ id, direction: "upload", name: file.name, size: file.size, dir, status: "waiting", loaded: 0 });
      queue.current.push({ id, file, dir });
    }
    setItems((prev) => [...prev, ...added]);
    void run();
  }, [run]);

  /**
   * Queues a folder upload into dir: its folders are made as their files
   * go, its empty ones too. A folder that is there already asks once
   * whether its files may replace the ones of the same names.
   */
  const addTree = useCallback(async (tree: FolderTree, dir: string) => {
    const tops = new Set([...tree.files.map((f) => f.path), ...tree.dirs].map((p) => p.split("/")[0]!));
    const keep = new Set<string>();
    const replace = new Set<string>();
    for (const top of tops) {
      if (!listed(dir)?.some((e) => e.name === top && e.type === "directory")) continue;
      if (await confirmMerge(top, dir)) replace.add(top);
      else keep.add(top);
    }
    const added: UploadItem[] = [];
    const top = (path: string) => path.split("/")[0]!;
    for (const { file, path } of tree.files) {
      if (keep.has(top(path))) continue;
      const id = nextId.current++;
      const parent = path.includes("/") ? joinDir(dir, path.slice(0, path.lastIndexOf("/"))) : dir;
      added.push({ id, direction: "upload", name: path, size: file.size, dir: parent, status: "waiting", loaded: 0 });
      queue.current.push({ id, file, dir: parent, overwrite: replace.has(top(path)), makeDir: parent !== dir });
    }
    // A folder with files is made with them; one without is made on its own.
    const withFiles = new Set(tree.files.map((f) => f.path));
    for (const path of tree.dirs) {
      if (keep.has(top(path)) || [...withFiles].some((f) => f.startsWith(`${path}/`)) || tree.dirs.some((d) => d.startsWith(`${path}/`))) continue;
      const id = nextId.current++;
      added.push({ id, direction: "upload", name: `${path}/`, size: 0, dir: joinDir(dir, path), status: "waiting", loaded: 0 });
      queue.current.push({ id, dir: joinDir(dir, path) });
    }
    if (added.length === 0) return;
    setItems((prev) => [...prev, ...added]);
    void run();
  }, [run, listed]);

  /** Downloads a file as it is, or a directory as a tar archive, and saves it. */
  const download = useCallback(async (entry: PodFileEntry) => {
    const archive = entry.type === "directory";
    const name = archive ? `${entry.name}.tar` : entry.name;
    const dir = entry.path.slice(0, entry.path.lastIndexOf("/")) || "/";
    const id = nextId.current++;
    const controller = new AbortController();
    controllers.current.set(id, controller);
    setItems((prev) => [...prev, { id, direction: "download", name, size: archive ? 0 : entry.size, dir, status: "downloading", loaded: 0 }]);
    try {
      const blob = await downloadPodFile(targetRef.current, entry.path, { archive, signal: controller.signal, onProgress: (loaded) => update(id, { loaded }) });
      saveBlob(blob, name);
      update(id, { status: "done", loaded: blob.size, size: blob.size });
    } catch (e) {
      update(id, isAbort(e) ? { status: "canceled" } : { status: "failed", error: failureText(e) });
    } finally {
      controllers.current.delete(id);
    }
  }, [targetRef, update]);

  const cancel = useCallback((id: number) => {
    const controller = controllers.current.get(id);
    if (controller) {
      controller.abort();
      return;
    }
    queue.current = queue.current.filter((j) => j.id !== id);
    update(id, { status: "canceled" });
  }, [update]);

  const dismiss = useCallback((id: number) => setItems((prev) => prev.filter((i) => i.id !== id)), []);
  const clearFinished = useCallback(() => setItems((prev) => prev.filter(isRunning)), []);

  // Leaving the Files view stops what is still going, and the list that
  // would say so goes with it: a toast does.
  useEffect(() => {
    const live = controllers.current;
    const waiting = queue;
    return () => {
      const stopped = live.size + waiting.current.length;
      waiting.current = [];
      for (const controller of live.values()) controller.abort();
      if (stopped > 0) kubeToast.info(t("podFiles.leave.canceled", { count: stopped }));
    };
  }, []);

  const active = items.some(isRunning);
  // Closing the tab mid-transfer asks first.
  useEffect(() => {
    if (!active) return;
    return holdUnload();
  }, [active]);

  return { items, add, addTree, download, cancel, dismiss, clearFinished, active, running: items.filter(isRunning).length };
}

/** dir/sub, for a folder in an uploaded folder. */
const joinDir = (dir: string, sub: string) => `${dir.replace(/\/+$/, "")}/${sub}`;

/** The directory dir is in. */
function parentDir(dir: string): string {
  const at = dir.replace(/\/+$/, "").lastIndexOf("/");
  return at > 0 ? dir.slice(0, at) : "/";
}

function confirmMerge(name: string, dir: string): Promise<boolean> {
  return confirm({
    title: t("podFiles.upload.mergeTitle", { name }),
    description: t("podFiles.upload.mergeBody", { name, dir }),
    confirmLabel: t("podFiles.upload.merge"),
    variant: "warning",
    guard: {},
  });
}

/** What was dropped on the Files view: files, and folders to read (readFolders). */
export function droppedItems(dt: DataTransfer): { files: File[]; folders: FileSystemDirectoryEntry[] } {
  const files: File[] = [];
  const folders: FileSystemDirectoryEntry[] = [];
  const items = Array.from(dt.items ?? []).filter((i) => i.kind === "file");
  if (items.length === 0) return { files: Array.from(dt.files), folders };
  // Read while the drop event lasts: the browser empties the items after it.
  for (const item of items) {
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
    const file = item.getAsFile();
    if (entry?.isDirectory) folders.push(entry as FileSystemDirectoryEntry);
    else if (file) files.push(file);
  }
  return { files, folders };
}

/** Every file and folder in folders, by its path from where they were dropped. */
export async function readFolders(folders: readonly FileSystemDirectoryEntry[]): Promise<FolderTree> {
  const tree: FolderTree = { files: [], dirs: [] };
  const walk = async (folder: FileSystemDirectoryEntry, path: string): Promise<void> => {
    tree.dirs.push(path);
    const reader = folder.createReader();
    // A reader gives the entries in batches, until an empty one.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (batch.length === 0) break;
      for (const entry of batch) {
        if (entry.isDirectory) await walk(entry as FileSystemDirectoryEntry, `${path}/${entry.name}`);
        else if (entry.isFile) tree.files.push({ file: await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)), path: `${path}/${entry.name}` });
      }
    }
  };
  for (const folder of folders) await walk(folder, folder.name);
  return tree;
}

/** The files of a folder picked with the folder picker (webkitdirectory), by their paths. */
export function pickedTree(files: readonly File[]): FolderTree {
  return { files: files.map((file) => ({ file, path: file.webkitRelativePath || file.name })), dirs: [] };
}

const STATUS_ICON: Record<UploadStatus, typeof Clock> = {
  waiting: Clock,
  uploading: Loader2,
  downloading: Download,
  done: CheckCircle2,
  failed: AlertCircle,
  canceled: Ban,
  kept: Ban,
};

function statusText(item: UploadItem): string {
  switch (item.status) {
    case "waiting": return t("podFiles.upload.waiting");
    case "uploading":
      if (isFolder(item)) return t("podFiles.upload.making");
      return t("podFiles.upload.progress", { loaded: formatBytes(item.loaded), size: formatBytes(item.size) });
    case "downloading":
      return item.size > 0
        ? t("podFiles.upload.progress", { loaded: formatBytes(item.loaded), size: formatBytes(item.size) })
        : formatBytes(item.loaded);
    case "done":
      if (item.direction === "download") return t("podFiles.downloads.done");
      return isFolder(item) ? t("podFiles.upload.made") : t("podFiles.upload.done", { dir: item.dir });
    case "failed": return t("podFiles.upload.failed");
    case "canceled": return t("podFiles.upload.canceled");
    case "kept": return t("podFiles.upload.kept");
  }
}

/** The summary the list starts with, which screen readers hear as it changes. */
function summary(items: readonly UploadItem[]): string {
  const ups = items.every((i) => i.direction === "upload");
  const downs = items.every((i) => i.direction === "download");
  const kind = ups ? "upload" : downs ? "downloads" : "transfer";
  const going = items.filter(isRunning).length;
  if (going > 0) return t(`podFiles.${kind}.going`, { count: going });
  const done = items.filter((i) => i.status === "done").length;
  const failed = items.filter((i) => i.status === "failed").length;
  if (failed > 0) return done > 0 ? t(`podFiles.${kind}.someFailed`, { count: failed, done }) : t(`podFiles.${kind}.allFailed`, { count: failed });
  return t(`podFiles.${kind}.allDone`, { count: done });
}

/** The transfers of a Files view, newest last. */
export function UploadList({ items, onCancel, onDismiss, onClear }: {
  items: readonly UploadItem[];
  onCancel: (id: number) => void;
  onDismiss: (id: number) => void;
  onClear: () => void;
}) {
  if (items.length === 0) return null;
  const active = items.some(isRunning);
  return (
    <section aria-label={t("podFiles.upload.listLabel")} className="border-b border-border bg-surface-secondary/20">
      <div className="flex items-center justify-between gap-2 px-4 pt-1.5 text-xs">
        <p role="status" className="font-medium text-content-secondary">{summary(items)}</p>
        {!active && (
          <button type="button" onClick={onClear} className="rounded px-1 text-content-tertiary hover:text-content hover:bg-surface-secondary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus">
            {t("podFiles.upload.clear")}
          </button>
        )}
      </div>
      <ul className="max-h-40 overflow-y-auto py-1">
        {items.map((item) => {
          const Icon = STATUS_ICON[item.status];
          const going = isRunning(item);
          const moving = (item.status === "uploading" && !isFolder(item)) || item.status === "downloading";
          return (
            <li key={item.id} className="flex items-start gap-2.5 px-4 py-1 text-xs">
              <Icon
                aria-hidden="true"
                className={cn(
                  "mt-px size-3.5 shrink-0",
                  item.status === "uploading" && "text-accent motion-safe:animate-spin",
                  item.status === "downloading" && "text-accent",
                  item.status === "done" && "text-status-success",
                  item.status === "failed" && "text-status-error",
                  (item.status === "waiting" || item.status === "canceled" || item.status === "kept") && "text-content-tertiary",
                )}
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="truncate font-mono text-content" title={item.name}>{item.name}</span>
                  <span className="shrink-0 tabular-nums text-content-tertiary">{statusText(item)}</span>
                </div>
                {moving && (
                  <ProgressBar
                    value={item.loaded}
                    max={item.size || 1}
                    indeterminate={item.size === 0}
                    size="sm"
                    label={item.direction === "download" ? t("podFiles.downloads.progressLabel", { name: item.name }) : t("podFiles.upload.progressLabel", { name: item.name })}
                  />
                )}
                {item.error && <p className="text-status-error break-words">{item.error}</p>}
              </div>
              <button
                type="button"
                onClick={() => (going ? onCancel(item.id) : onDismiss(item.id))}
                className="-my-0.5 shrink-0 rounded p-0.5 text-content-tertiary hover:text-content hover:bg-surface-secondary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
                aria-label={going
                  ? t(item.direction === "download" ? "podFiles.downloads.cancel" : "podFiles.upload.cancel", { name: item.name })
                  : t("podFiles.upload.dismiss", { name: item.name })}
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
