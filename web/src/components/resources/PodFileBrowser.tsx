// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** In-browser file browser for pod containers via exec tar piping. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  Bug,
  ChevronRight,
  Download,
  Eye,
  File,
  FileCode,
  FileImage,
  FileLock2,
  FileText,
  Folder,
  FolderUp,
  Home,
  Link2,
  Loader2,
  RefreshCw,
  Search,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useLeaveGuard } from "@/components/detail/leaveGuard";
import { PermissionGate } from "@/components/PermissionGate";
import { warnDebuggerCantRead } from "@/components/terminal/debugNotice";
import { Button } from "@/components/ui";
import { useOnChange } from "@/hooks/useOnChange";
import { currentLocale, t } from "@/i18n";
import { apiClient, ApiError, retryWontHelp } from "@/lib/api";
import { formatDateTime } from "@/lib/date-format";
import { debugContainerFor, debugFailure, TARGET_ROOT } from "@/lib/terminal/debug-container";
import { cn, formatBytes } from "@/lib/utils";
import type { PodFileEntry } from "@/types/kubernetes";

import { droppedItems, pickedTree, podFilesKey, type PodFilesListing, readFolders, UploadList, usePodFileUploads } from "./PodFileUploads";

/** Maximum file size (in bytes) that can be viewed inline. */
const MAX_VIEWABLE_SIZE = 1_048_576; // 1 MB

/** Known text-viewable extensions for syntax-aware display. */
const TEXT_EXTENSIONS = new Set([
  ".txt", ".log", ".md", ".json", ".yaml", ".yml", ".xml",
  ".toml", ".ini", ".cfg", ".conf", ".properties",
  ".sh", ".bash", ".zsh", ".fish",
  ".py", ".rb", ".js", ".ts", ".jsx", ".tsx", ".go", ".rs", ".java",
  ".c", ".cpp", ".h", ".hpp", ".cs",
  ".html", ".css", ".scss", ".less",
  ".sql", ".graphql", ".proto",
  ".env", ".gitignore", ".dockerignore", ".editorconfig",
  "Dockerfile", "Makefile", "Procfile",
]);

interface PodFileBrowserProps {
  /** Name of the pod to browse. */
  podName: string;
  /** Namespace the pod lives in. */
  namespace: string;
  /** Container name within the pod. */
  containerName: string;
  /** Where to start; "/" by default (a debug container starts at its target's /proc/1/root/). */
  initialPath?: string;
  /** Files may be uploaded: the user may exec in the pod and the cluster isn't read-only. */
  canUpload?: boolean;
  /**
   * Browse another container instead: a debug container, for one whose
   * image has no shell. Without it the view offers none.
   */
  onUseContainer?: (container: string) => void;
}

/** Get the file extension (lowercase) for a filename. */
function getExtension(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

/** Determine whether a file extension is likely viewable as text. */
function isTextFile(name: string): boolean {
  const ext = getExtension(name);
  return TEXT_EXTENSIONS.has(ext) || TEXT_EXTENSIONS.has(name);
}

/** Return an appropriate icon component for a file entry based on type and name. */
function FileIcon({ entry }: { entry: PodFileEntry }) {
  if (entry.type === "directory") {
    return <Folder className="w-4 h-4 text-accent flex-shrink-0" aria-hidden="true" />;
  }
  if (entry.type === "symlink") {
    return <Link2 className="w-4 h-4 text-accent-purple flex-shrink-0" aria-hidden="true" />;
  }

  const ext = getExtension(entry.name);
  // Code files
  if ([".js", ".ts", ".jsx", ".tsx", ".go", ".py", ".rs", ".java", ".rb", ".c", ".cpp", ".cs"].includes(ext)) {
    return <FileCode className="w-4 h-4 text-chart-6 flex-shrink-0" aria-hidden="true" />;
  }
  // Image files
  if ([".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico"].includes(ext)) {
    return <FileImage className="w-4 h-4 text-chart-3 flex-shrink-0" aria-hidden="true" />;
  }
  // Lock/secret files
  if ([".key", ".pem", ".crt", ".cert"].includes(ext) || entry.name.includes("secret") || entry.name.includes("password")) {
    return <FileLock2 className="w-4 h-4 text-status-error flex-shrink-0" aria-hidden="true" />;
  }
  // Text files
  if (isTextFile(entry.name)) {
    return <FileText className="w-4 h-4 text-content-secondary flex-shrink-0" aria-hidden="true" />;
  }
  // Default
  return <File className="w-4 h-4 text-content-tertiary flex-shrink-0" aria-hidden="true" />;
}

/** Format a date string for display in the file listing. */
function formatModifiedDate(dateStr: string): string {
  if (!dateStr) return "-";
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return formatDateTime(d);
  } catch {
    /* Invalid date string - return raw value as-is */
    return dateStr;
  }
}

/** Join path segments, normalizing double slashes. */
function joinPath(...segments: string[]): string {
  return segments.join("/").replace(/\/+/g, "/");
}

/** Get parent path from a given path. */
function parentPath(path: string): string {
  if (path === "/" || path === "") return "/";
  const parts = path.replace(/\/$/, "").split("/");
  parts.pop();
  return parts.length <= 1 ? "/" : parts.join("/");
}

/** Split path into breadcrumb segments. */
function pathSegments(path: string): { label: string; path: string }[] {
  const parts = path.split("/").filter(Boolean);
  const segments: { label: string; path: string }[] = [{ label: "/", path: "/" }];
  let current = "";
  for (const part of parts) {
    current += `/${part}`;
    segments.push({ label: part, path: current });
  }
  return segments;
}

/** Loading skeleton that mimics the directory listing layout. */
function FileBrowserSkeleton() {
  return (
    <div className="animate-pulse" role="status" aria-label={t("podFiles.loadingDirectory")} aria-busy="true">
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 px-4 py-2.5 border-b border-border/30">
          <div className="w-4 h-4 rounded bg-content-tertiary/10" />
          <div className="flex-1 flex items-center gap-4">
            <div className={cn("h-3.5 rounded bg-content-tertiary/10", i % 3 === 0 ? "w-40" : i % 3 === 1 ? "w-28" : "w-52")} />
            <div className="h-3 w-16 rounded bg-content-tertiary/8 ml-auto" />
            <div className="h-3 w-20 rounded bg-content-tertiary/8" />
            <div className="h-3 w-24 rounded bg-content-tertiary/8" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Inline file content viewer with basic syntax styling. */
function FileViewer({
  content,
  fileName,
  fileSize,
  isLoading,
  error,
  onClose,
  onDownload,
}: {
  content: string | null;
  fileName: string;
  fileSize: number;
  isLoading: boolean;
  error: Error | null;
  onClose: () => void;
  onDownload: () => void;
}) {
  const tooLarge = fileSize > MAX_VIEWABLE_SIZE;

  return (
    <div className="flex flex-col h-full border-t border-border bg-surface">
      {/* Viewer header */}
      <div className="flex items-center justify-between px-4 py-2 border-b border-border bg-surface-secondary/50">
        <div className="flex items-center gap-2 min-w-0">
          <Eye className="w-4 h-4 text-accent flex-shrink-0" aria-hidden="true" />
          <span className="text-sm font-medium text-content truncate">{fileName}</span>
          <span className="text-xs text-content-tertiary">({formatBytes(fileSize)})</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onDownload}
            className="p-1.5 rounded-md hover:bg-surface-secondary text-content-secondary hover:text-content transition-colors"
            aria-label={t("podFiles.download", { fileName })}
            title={t("podFiles.downloadFile")}
          >
            <Download className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md hover:bg-surface-secondary text-content-secondary hover:text-content transition-colors"
            aria-label={t("podFiles.closeFileViewer")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Content area */}
      <div className="flex-1 overflow-auto">
        {tooLarge ? (
          <div className="flex flex-col items-center justify-center h-full gap-3 text-center p-4">
            <AlertTriangle className="w-8 h-8 text-status-warning" aria-hidden="true" />
            <p className="text-sm text-content-secondary">
              {t("podFiles.fileIsTooLarge", { fileSize: formatBytes(fileSize), MAX_VIEWABLE_SIZE: formatBytes(MAX_VIEWABLE_SIZE) })}
            </p>
            <Button
              type="button"
              onClick={onDownload}
              className="text-sm"
            >
              <Download className="w-4 h-4" />
              {t("podFiles.downloadInstead")}
            </Button>
          </div>
        ) : isLoading ? (
          <div className="flex items-center justify-center h-full">
            <Loader2 className="w-6 h-6 text-accent animate-spin" aria-label={t("podFiles.loadingFileContent")} />
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center h-full gap-2 text-center p-4">
            <AlertTriangle className="w-6 h-6 text-status-error" aria-hidden="true" />
            <p className="text-sm text-status-error">
              {error instanceof ApiError && error.status === 403
                ? t("podFiles.permissionDeniedCannotRead")
                : error instanceof ApiError && error.status === 404
                  ? t("podFiles.fileNotFound")
                  : t("podFiles.error", { message: error.message })}
            </p>
          </div>
        ) : (
          <pre className="p-4 text-xs font-mono text-content-secondary leading-relaxed whitespace-pre-wrap break-all">
            {content ?? ""}
          </pre>
        )}
      </div>
    </div>
  );
}

/**
 * The Files view of a container whose image has no shell, as the Terminal
 * view's: a debug container (busybox, sharing the container's processes)
 * browses its files under /proc/1/root. It is offered as the pod page's
 * Debug is, where the user may patch pods/ephemeralcontainers.
 */
function NoShellFiles({ namespace, pod, container, message, onUseContainer }: {
  namespace: string;
  pod: string;
  container: string;
  message: string;
  onUseContainer?: (container: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ reason: string; hint?: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const start = async () => {
    if (busy || !onUseContainer) return;
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy(true);
    setProblem(null);
    try {
      let reads = true;
      const name = await debugContainerFor(namespace, pod, container, ctrl.signal, undefined, {
        onAdded: (_n, r) => { reads = r; },
        onReused: (_n, r) => { reads = r; },
      });
      warnDebuggerCantRead(name, container, reads);
      onUseContainer(name);
    } catch (e: unknown) {
      if (!ctrl.signal.aborted) setProblem(debugFailure(e));
    } finally {
      if (!ctrl.signal.aborted) setBusy(false);
    }
  };
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-3 px-4 py-12 text-center" role="status">
      <AlertTriangle className="size-8 text-status-warning" aria-hidden="true" />
      <p className="text-sm text-content-secondary">{message}</p>
      {onUseContainer && (
        <>
          <PermissionGate action="pod:debug" namespace={namespace} name={pod}>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              iconLeft={busy ? <Loader2 className="size-3.5 animate-spin" /> : <Bug className="size-3.5" />}
              onClick={() => void start()}
            >
              {busy ? t("noShell.startingDebug") : t("noShell.debug")}
            </Button>
          </PermissionGate>
          <p className="text-xs leading-relaxed text-content-tertiary">{t("podFiles.noShellDebugHint", { root: TARGET_ROOT })}</p>
        </>
      )}
      {problem && (
        <div role="alert" className="space-y-1">
          <p className="text-xs text-status-error">{t("noShell.debugFailed", { reason: problem.reason })}</p>
          {problem.hint && <p className="text-xs text-content-secondary">{problem.hint}</p>}
        </div>
      )}
    </div>
  );
}

/**
 * PodFileBrowser - Browse the filesystem of a running pod container.
 *
 * Fetches directory listings and file contents from the KubeGlass API.
 * Includes breadcrumb navigation, inline file viewing, and file downloads.
 */
export function PodFileBrowser({ podName, namespace, containerName, initialPath = "/", canUpload = false, onUseContainer }: PodFileBrowserProps) {
  const [currentPath, setCurrentPath] = useState(initialPath);
  const [pathInput, setPathInput] = useState(initialPath);
  const [viewingFile, setViewingFile] = useState<PodFileEntry | null>(null);
  const [sortKey, setSortKey] = useState<"name" | "size" | "modifiedAt">("name");
  const [sortAsc, setSortAsc] = useState(true);
  const queryClient = useQueryClient();
  const pathInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const uploadButtonRef = useRef<HTMLButtonElement>(null);
  const refreshButtonRef = useRef<HTMLButtonElement>(null);
  const [dragging, setDragging] = useState(false);
  const uploads = usePodFileUploads({ namespace, pod: podName, container: containerName });
  // Leaving the view, or this container's, cancels the transfers: the page asks first.
  useLeaveGuard(uploads.running > 0 ? {
    tab: "shell",
    views: ["files"],
    part: containerName,
    ask: {
      title: t("podFiles.leave.title", { count: uploads.running }),
      description: t("podFiles.leave.body", { count: uploads.running }),
      confirmLabel: t("podFiles.leave.confirm"),
      cancelLabel: t("podFiles.leave.stay"),
    },
  } : null);

  // Keep the editable path box in sync when navigation changes the path.
  useOnChange(currentPath, setPathInput);

  const listQuery = useQuery<PodFilesListing, Error>({
    queryKey: podFilesKey({ namespace, pod: podName, container: containerName }, currentPath),
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<{ data?: PodFileEntry[]; meta?: { total?: number } }>(
        `/api/v1/namespaces/${namespace}/pods/${podName}/files`,
        {
          params: { path: currentPath, container: containerName },
          signal,
        },
      );
      const entries = res?.data ?? [];
      return { entries, total: Math.max(res?.meta?.total ?? 0, entries.length) };
    },
    // The container is unknown until the pod has loaded; the API requires it.
    enabled: !!containerName,
    staleTime: 30_000,
    retry: (count, error) => {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
      // Nor a listing that ran out of time (504 timeout): asking again takes as long.
      return count < 2 && !retryWontHelp(error);
    },
  });
  const shown = listQuery.data?.entries.length ?? 0;
  const leftOut = listQuery.data ? listQuery.data.total - shown : 0;

  const fileContentQuery = useQuery<string, Error>({
    queryKey: ["pod-file-content", namespace, podName, containerName, viewingFile?.path],
    queryFn: async ({ signal }) => {
      if (!viewingFile) return "";
      const res = await apiClient.get<{ data?: { content: string } }>(
        `/api/v1/namespaces/${namespace}/pods/${podName}/files/content`,
        {
          params: { path: viewingFile.path, container: containerName },
          signal,
        },
      );
      return res?.data?.content ?? "";
    },
    enabled: !!viewingFile && viewingFile.size <= MAX_VIEWABLE_SIZE,
    staleTime: 15_000,
  });

  const sortedEntries = useMemo(() => {
    const entries = listQuery.data?.entries ?? [];
    const sorted = [...entries].sort((a, b) => {
      // Directories always first
      if (a.type === "directory" && b.type !== "directory") return -1;
      if (a.type !== "directory" && b.type === "directory") return 1;

      let cmp = 0;
      switch (sortKey) {
        case "name":
          cmp = a.name.localeCompare(b.name);
          break;
        case "size":
          cmp = a.size - b.size;
          break;
        case "modifiedAt":
          cmp = new Date(a.modifiedAt).getTime() - new Date(b.modifiedAt).getTime();
          break;
      }
      return sortAsc ? cmp : -cmp;
    });
    return sorted;
  }, [listQuery.data, sortKey, sortAsc]);

  const breadcrumbs = useMemo(() => pathSegments(currentPath), [currentPath]);

  /** Navigate into a directory. */
  const navigateTo = useCallback((path: string) => {
    setViewingFile(null);
    setCurrentPath(path);
  }, []);

  /** Handle clicking a file entry - view or open. */
  const handleEntryClick = useCallback(
    (entry: PodFileEntry) => {
      if (entry.type === "directory") {
        navigateTo(entry.path);
      } else if (entry.type === "symlink" && entry.target) {
        // For symlinks, try to navigate to the target
        const targetPath = entry.target.startsWith("/")
          ? entry.target
          : joinPath(currentPath, entry.target);
        navigateTo(targetPath);
      } else {
        setViewingFile(entry);
      }
    },
    [navigateTo, currentPath],
  );

  /** Navigate up to the parent directory. */
  const goUp = useCallback(() => {
    navigateTo(parentPath(currentPath));
  }, [currentPath, navigateTo]);

  /** Navigate to root. */
  const goHome = useCallback(() => {
    navigateTo("/");
  }, [navigateTo]);

  /** Submit the path input for direct navigation. */
  const handlePathSubmit = useCallback(
    (e: React.SubmitEvent<HTMLFormElement>) => {
      e.preventDefault();
      const cleaned = pathInput.trim() || "/";
      navigateTo(cleaned.startsWith("/") ? cleaned : `/${cleaned}`);
    },
    [pathInput, navigateTo],
  );

  /** Refresh the current directory listing. */
  const handleRefresh = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: podFilesKey({ namespace, pod: podName, container: containerName }, currentPath),
    });
  }, [queryClient, namespace, podName, containerName, currentPath]);

  // The image has no shell (the server's 422): nothing here runs, so
  // uploads, Retry and the drop area can't help; a debug container can.
  const noShell = listQuery.error instanceof ApiError && listQuery.error.status === 422 && listQuery.error.errorCode === "bad_request";
  const uploadsHere = canUpload && !noShell;

  // Files dragged anywhere over the view go to the directory it shows.
  const dragsFiles = (e: React.DragEvent) => uploadsHere && e.dataTransfer.types.includes("Files");
  // Dropped elsewhere on the page, the browser would open the file in place of KubeGlass.
  useEffect(() => {
    const refuse = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", refuse);
    window.addEventListener("drop", refuse);
    return () => {
      window.removeEventListener("dragover", refuse);
      window.removeEventListener("drop", refuse);
    };
  }, []);
  const dropHandlers = {
    onDragEnter: (e: React.DragEvent) => {
      if (!dragsFiles(e)) return;
      e.preventDefault();
      setDragging(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!dragsFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
    },
    onDrop: (e: React.DragEvent) => {
      if (!dragsFiles(e)) return;
      e.preventDefault();
      setDragging(false);
      const { files, folders } = droppedItems(e.dataTransfer);
      if (files.length) uploads.add(files, currentPath);
      const dir = currentPath;
      if (folders.length) void readFolders(folders).then((tree) => uploads.addTree(tree, dir), () => uploads.add([], dir));
    },
  };

  /** After the transfers list goes, the focus goes where uploads start. */
  const focusAfterList = () => requestAnimationFrame(() => (uploadButtonRef.current ?? refreshButtonRef.current)?.focus());
  const clearTransfers = () => {
    uploads.clearFinished();
    focusAfterList();
  };
  const dismissTransfer = (id: number) => {
    uploads.dismiss(id);
    if (uploads.items.length === 1) focusAfterList();
  };

  /** Download a file as-is, or a directory as a tar archive, listed with the uploads. */
  const { download } = uploads;
  const handleDownload = useCallback((entry: PodFileEntry) => void download(entry), [download]);

  /** Toggle sort key or reverse direction. */
  const handleSort = useCallback(
    (key: "name" | "size" | "modifiedAt") => {
      if (sortKey === key) {
        setSortAsc((prev) => !prev);
      } else {
        setSortKey(key);
        setSortAsc(true);
      }
    },
    [sortKey],
  );

  // The server explains exec failures (missing path, no shell in the image) in plain words.
  const errorMessage = listQuery.error
    ? listQuery.error instanceof ApiError && listQuery.error.serverMessage
      ? listQuery.error.serverMessage
      : t("podFiles.couldNotList", { error: listQuery.error.message })
    : null;

  return (
    // The whole view takes dropped files, not only the listing; the Upload buttons do the same from the keyboard.
    <div className="relative flex flex-col h-full bg-surface overflow-hidden" {...(uploadsHere ? dropHandlers : {})}>
      {dragging && (
        <div className="pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-accent bg-surface-elevated/90 text-sm text-content">
          <Upload className="size-6 text-accent" aria-hidden="true" />
          <p>{t("podFiles.upload.dropHere", { dir: currentPath })}</p>
        </div>
      )}
      <div className="flex items-center gap-2 px-4 py-2 border-b border-border bg-surface-secondary/30">
        {/* Back / Home buttons */}
        <button
          type="button"
          onClick={goUp}
          disabled={currentPath === "/"}
          className={cn(
            "p-1.5 rounded-md transition-colors",
            "hover:bg-surface-secondary text-content-secondary hover:text-content",
            "disabled:opacity-30 disabled:cursor-not-allowed",
          )}
          aria-label={t("podFiles.goToParentDirectory")}
          title={t("podFiles.parentDirectory")}
        >
          <ArrowLeft className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={goHome}
          disabled={currentPath === "/"}
          className={cn(
            "p-1.5 rounded-md transition-colors",
            "hover:bg-surface-secondary text-content-secondary hover:text-content",
            "disabled:opacity-30 disabled:cursor-not-allowed",
          )}
          aria-label={t("podFiles.goToRootDirectory")}
          title={t("podFiles.root")}
        >
          <Home className="w-4 h-4" />
        </button>

        {/* Path input */}
        <form onSubmit={handlePathSubmit} className="flex-1 flex items-center">
          <div className="relative flex-1">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-content-tertiary pointer-events-none" aria-hidden="true" />
            <input
              ref={pathInputRef}
              type="text"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              className={cn(
                "w-full pl-8 pr-3 py-1.5 text-xs font-mono rounded-md border border-border",
                "bg-surface text-content placeholder:text-content-tertiary",
                "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent focus-visible:border-accent",
              )}
              placeholder={t("podFiles.enterPath")}
              aria-label={t("podFiles.filePath")}
            />
          </div>
        </form>

        {/* Refresh button */}
        <button
          ref={refreshButtonRef}
          type="button"
          onClick={handleRefresh}
          disabled={listQuery.isFetching}
          className={cn(
            "p-1.5 rounded-md transition-colors",
            "hover:bg-surface-secondary text-content-secondary hover:text-content",
            "disabled:opacity-50",
          )}
          aria-label={t("podFiles.refreshDirectory")}
          title={t("common.refresh")}
        >
          <RefreshCw className={cn("w-4 h-4", listQuery.isFetching && "animate-spin")} />
        </button>

        {uploadsHere && (
          <>
            <Button
              ref={uploadButtonRef}
              size="sm"
              iconLeft={<Upload className="size-3.5" />}
              onClick={() => fileInputRef.current?.click()}
              aria-label={t("podFiles.upload.button", { dir: currentPath })}
              title={t("podFiles.upload.button", { dir: currentPath })}
            >
              <span className="hidden sm:inline">{t("podFiles.upload.label")}</span>
            </Button>
            <Button
              size="sm"
              iconLeft={<FolderUp className="size-3.5" />}
              onClick={() => folderInputRef.current?.click()}
              aria-label={t("podFiles.upload.folderButton", { dir: currentPath })}
              title={t("podFiles.upload.folderButton", { dir: currentPath })}
            >
              <span className="hidden md:inline">{t("podFiles.upload.folderLabel")}</span>
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              tabIndex={-1}
              onChange={(e) => {
                uploads.add(Array.from(e.target.files ?? []), currentPath);
                // The same file can be picked again.
                e.target.value = "";
              }}
            />
            <input
              ref={folderInputRef}
              type="file"
              hidden
              tabIndex={-1}
              // The browser's folder picker; React passes the attribute as it is.
              {...{ webkitdirectory: "" }}
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                if (picked.length) void uploads.addTree(pickedTree(picked), currentPath);
                e.target.value = "";
              }}
            />
          </>
        )}
      </div>

      <nav className="flex items-center gap-1 px-4 py-1.5 border-b border-border/50 bg-surface overflow-x-auto" aria-label={t("podFiles.folderPath")}>
        {breadcrumbs.map((seg, i) => (
          <span key={seg.path} className="flex items-center gap-1 flex-shrink-0">
            {i > 0 && <ChevronRight className="w-3 h-3 text-content-tertiary" aria-hidden="true" />}
            <button
              type="button"
              onClick={() => navigateTo(seg.path)}
              className={cn(
                "text-xs rounded px-1 py-0.5 transition-colors",
                i === breadcrumbs.length - 1
                  ? "text-content font-medium"
                  : "text-content-secondary hover:text-content hover:bg-surface-secondary",
              )}
            >
              {seg.label}
            </button>
          </span>
        ))}
      </nav>

      <UploadList items={uploads.items} onCancel={uploads.cancel} onDismiss={dismissTransfer} onClear={clearTransfers} />

      <div className="relative flex-1 flex flex-col overflow-hidden">
        {/* File viewer (when a file is selected) */}
        {viewingFile ? (
          <FileViewer
            content={fileContentQuery.data ?? null}
            fileName={viewingFile.name}
            fileSize={viewingFile.size}
            isLoading={fileContentQuery.isLoading}
            error={fileContentQuery.error}
            onClose={() => setViewingFile(null)}
            onDownload={() => handleDownload(viewingFile)}
          />
        ) : (
          /* Directory listing */
          <div className="flex-1 overflow-auto scroll-pt-9">
            {/* Column headers */}
            <div className="sticky top-0 z-10 flex items-center gap-3 px-4 py-2 border-b border-border bg-surface-secondary/50 text-xs font-medium text-content-tertiary">
              <div className="w-4" /> {/* Icon column */}
              <button
                type="button"
                onClick={() => handleSort("name")}
                className="flex-1 text-left hover:text-content transition-colors"
              >
                {t("common.name")} {sortKey === "name" && (sortAsc ? "↑" : "↓")}
              </button>
              <button
                type="button"
                onClick={() => handleSort("size")}
                className="w-16 text-right hover:text-content transition-colors"
              >
                {t("podFiles.size")} {sortKey === "size" && (sortAsc ? "↑" : "↓")}
              </button>
              <span className="w-20 text-left hidden sm:block">{t("podFiles.permissions")}</span>
              <button
                type="button"
                onClick={() => handleSort("modifiedAt")}
                className="w-36 text-left hidden md:block hover:text-content transition-colors"
              >
                {t("podFiles.modified")} {sortKey === "modifiedAt" && (sortAsc ? "↑" : "↓")}
              </button>
              <span className="w-8" /> {/* Action column */}
            </div>

            {/* Loading state */}
            {listQuery.isLoading || !containerName ? (
              <FileBrowserSkeleton />
            ) : noShell ? (
              <NoShellFiles namespace={namespace} pod={podName} container={containerName} message={errorMessage ?? ""} onUseContainer={onUseContainer} />
            ) : errorMessage ? (
              /* Error state */
              <div className="flex flex-col items-center justify-center py-16 gap-3 text-center">
                <AlertTriangle className="w-8 h-8 text-status-error" aria-hidden="true" />
                <p className="text-sm text-status-error max-w-sm">{errorMessage}</p>
                <Button
                  type="button"
                  onClick={handleRefresh}
                  className="text-sm"
                >
                  <RefreshCw className="w-4 h-4" />
                  {t("common.retry")}
                </Button>
              </div>
            ) : sortedEntries.length === 0 ? (
              /* Empty state */
              <div className="flex flex-col items-center justify-center py-16 gap-2 text-center">
                <Folder className="w-8 h-8 text-content-tertiary" aria-hidden="true" />
                <p className="text-sm text-content-secondary">{t("podFiles.directoryIsEmpty")}</p>
              </div>
            ) : (
              /* File entries */
              <>
              {leftOut > 0 && (
                <p className="border-b border-border/30 bg-status-warning-muted px-4 py-2 text-xs text-content" role="note">
                  {t("podFiles.firstOf", { shown: shown.toLocaleString(currentLocale()), total: (listQuery.data?.total ?? 0).toLocaleString(currentLocale()) })}
                </p>
              )}
              <ul aria-label={t("podFiles.contentsOf", { currentPath })}>
                {sortedEntries.map((entry) => (
                  <li key={entry.name} className="flex items-center gap-3 pr-4 border-b border-border/30 last:border-0 hover:bg-surface-secondary/50 transition-colors">
                    <button
                      type="button"
                      onClick={() => handleEntryClick(entry)}
                      className={cn(
                        "flex-1 min-w-0 flex items-center gap-3 py-2 pl-4 text-left",
                        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus focus-visible:bg-surface-secondary/50",
                      )}
                    >
                      <FileIcon entry={entry} />
                      <div className="flex-1 min-w-0">
                        <span
                          className={cn(
                            "text-sm truncate block",
                            entry.type === "directory" ? "text-accent font-medium" : "text-content",
                          )}
                        >
                          {entry.name}
                          {entry.type === "directory" && "/"}
                          {entry.type === "symlink" && entry.target && (
                            <span className="text-content-tertiary ml-1">→ {entry.target}</span>
                          )}
                        </span>
                      </div>
                      <span className="w-16 text-right text-xs text-content-tertiary tabular-nums">
                        {entry.type === "file" ? formatBytes(entry.size) : "-"}
                      </span>
                      <span className="w-20 text-xs font-mono text-content-tertiary hidden sm:block">
                        {entry.permissions || "-"}
                      </span>
                      <span className="w-36 text-xs text-content-tertiary hidden md:block truncate">
                        {formatModifiedDate(entry.modifiedAt)}
                      </span>
                    </button>
                    {/* Beside the row's button, not in it: a button can't hold another. */}
                    <div className="w-8 flex justify-end">
                      {(entry.type === "file" || entry.type === "directory") && (
                        <button
                          type="button"
                          onClick={() => handleDownload(entry)}
                          className="p-1 rounded hover:bg-surface-secondary text-content-tertiary hover:text-content transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
                          aria-label={entry.type === "directory" ? t("podFiles.downloadFolder", { name: entry.name }) : t("podFiles.download2", { name: entry.name })}
                          title={entry.type === "directory" ? t("podFiles.downloadFolderShort") : t("podFiles.download3")}
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              </>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between px-4 py-1.5 border-t border-border bg-surface-secondary/30 text-xs text-content-tertiary">
        <span>
          {listQuery.data
            ? `${t("podFileBrowser.n.item", { count: listQuery.data.total })}`
            : "-"}
        </span>
        <span className="font-mono">{currentPath}</span>
        <span>{containerName}</span>
      </div>
    </div>
  );
}
