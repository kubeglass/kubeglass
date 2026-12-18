// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A container's files for the Files view in demo mode, as
 * GET /api/v1/namespaces/{ns}/pods/{pod}/files and …/files/content answer
 * (internal/api/pod_files_handlers.go): a small image with the app in /app.
 * Files uploaded in the demo join it until the page reloads.
 */
import { ApiError } from "@/lib/api";
import type { UploadOptions, UploadTarget } from "@/lib/pod-upload";

import { ago, envelope } from "./helpers";

type Kind = "file" | "directory" | "symlink";
interface Node { type: Kind; size?: number; minutes: number; target?: string; content?: (app: string) => string }

const DIR = (minutes = 30 * 1440): Node => ({ type: "directory", size: 4096, minutes });
const FILE = (content: (app: string) => string, minutes = 3 * 1440): Node => ({ type: "file", minutes, content });

const TREE: Record<string, Record<string, Node>> = {
  "/": { app: DIR(3 * 1440), bin: DIR(), etc: DIR(), lib: { type: "symlink", size: 7, minutes: 30 * 1440, target: "usr/lib" }, tmp: DIR(5), usr: DIR(), var: DIR() },
  "/app": {
    "config.yaml": FILE((app) => `service: ${app}\nlisten: 0.0.0.0:8080\nlog:\n  level: info\n  format: json\nmetrics:\n  path: /metrics\n`),
    "package.json": FILE((app) => `{\n  "name": "${app}",\n  "version": "2.1.0",\n  "main": "dist/server.js",\n  "scripts": { "start": "node dist/server.js" }\n}\n`),
    dist: DIR(3 * 1440),
    node_modules: DIR(3 * 1440),
  },
  "/app/dist": {
    "server.js": FILE(() => `"use strict";\nconst { start } = require("./app");\nstart({ port: Number(process.env.PORT ?? 8080) });\n`),
    "app.js": FILE(() => `"use strict";\nexports.start = ({ port }) => require("http").createServer(handler).listen(port);\n`),
  },
  "/etc": {
    hostname: FILE((app) => `${app}\n`, 50),
    hosts: FILE(() => `127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n`, 50),
    "resolv.conf": FILE(() => `search production.svc.cluster.local svc.cluster.local cluster.local\nnameserver 10.96.0.10\noptions ndots:5\n`, 50),
    "os-release": FILE(() => `NAME="Alpine Linux"\nID=alpine\nVERSION_ID=3.20.3\nPRETTY_NAME="Alpine Linux v3.20"\n`, 30 * 1440),
  },
  "/tmp": {},
};

/** The app's name from its pod's name: notification-svc-8f7e6d5c4-kl012 → notification-svc. */
function appOf(pod: string): string {
  const parts = pod.split("-");
  return parts.length > 2 ? parts.slice(0, -2).join("-") : pod;
}

function clean(path: string): string {
  const p = `/${path}`.replace(/\/+/g, "/");
  return p.length > 1 ? p.replace(/\/$/, "") : p;
}

function notFound(path: string): never {
  throw new ApiError(404, "Not Found", { error: "not_found", message: `${path}: no such file or directory` });
}

/** A file uploaded in the demo; content when it is text the preview can show. */
interface Uploaded { size: number; at: string; content?: string }

/** The demo's uploads, by pod and directory, then by name. */
const UPLOADS = new Map<string, Map<string, Uploaded>>();
const uploadsIn = (pod: string, dir: string) => UPLOADS.get(`${pod}\n${dir}`);

/** The folders made in the demo (folder uploads), by pod. */
const MADE = new Map<string, Set<string>>();

/** Whether dir is a directory in the demo image, or one made in the demo. */
function isDir(dir: string, pod?: string): boolean {
  if (TREE[dir] || (pod && MADE.get(pod)?.has(dir))) return true;
  const parent = TREE[dir.slice(0, dir.lastIndexOf("/")) || "/"];
  return parent?.[dir.slice(dir.lastIndexOf("/") + 1)]?.type === "directory";
}

/** The demo's mkdir -p (POST …/files/mkdir): a file in the way is a 409. */
export function makeDemoDirectory(target: { pod: string }, path: string): void {
  const dir = clean(path);
  const made = MADE.get(target.pod) ?? new Set<string>();
  let at = "";
  for (const part of dir.split("/").filter(Boolean)) {
    const parent = at || "/";
    at = `${at}/${part}`;
    if (isDir(at, target.pod)) continue;
    if (TREE[parent]?.[part] || uploadsIn(target.pod, parent)?.has(part)) {
      throw new ApiError(409, "Conflict", { error: "conflict", message: `A file is in the way of the folder ${dir}.` });
    }
    made.add(at);
  }
  MADE.set(target.pod, made);
}

export function demoPodFiles(pod: string, path: string) {
  const dir = clean(path);
  // A directory the demo doesn't fill in is an empty one; anything else isn't there.
  if (!isDir(dir, pod)) notFound(dir);
  const app = appOf(pod);
  const at = (name: string) => (dir === "/" ? `/${name}` : `${dir}/${name}`);
  const uploads = uploadsIn(pod, dir);
  const image = Object.entries(TREE[dir] ?? {}).filter(([name]) => !uploads?.has(name)).map(([name, n]) => ({
    name,
    path: at(name),
    type: n.type,
    size: n.size ?? n.content?.(app).length ?? 0,
    permissions: n.type === "directory" ? "drwxr-xr-x" : n.type === "symlink" ? "lrwxrwxrwx" : "-rw-r--r--",
    owner: dir.startsWith("/app") ? "node" : "root",
    group: dir.startsWith("/app") ? "node" : "root",
    modifiedAt: ago(n.minutes),
    ...(n.target && { target: n.target }),
  }));
  const uploaded = [...(uploads ?? [])].map(([name, u]) => ({
    name, path: at(name), type: "file" as const, size: u.size, permissions: "-rw-r--r--", owner: "root", group: "root", modifiedAt: u.at,
  }));
  const folders = [...(MADE.get(pod) ?? [])]
    .filter((d) => (d.slice(0, d.lastIndexOf("/")) || "/") === dir && !TREE[dir]?.[d.slice(d.lastIndexOf("/") + 1)])
    .map((d) => {
      const name = d.slice(d.lastIndexOf("/") + 1);
      return { name, path: d, type: "directory" as const, size: 4096, permissions: "drwxr-xr-x", owner: "root", group: "root", modifiedAt: new Date().toISOString() };
    });
  return envelope([...image, ...folders, ...uploaded]);
}

export function demoPodFileContent(pod: string, path: string) {
  const file = clean(path);
  const at = file.lastIndexOf("/");
  const dir = file.slice(0, at) || "/";
  const name = file.slice(at + 1);
  const uploaded = uploadsIn(pod, dir)?.get(name);
  if (uploaded) {
    if (uploaded.content === undefined) {
      throw new ApiError(415, "Unsupported Media Type", { error: "bad_request", message: "This is a binary file. Download it instead." });
    }
    return envelope({ content: uploaded.content, size: uploaded.size });
  }
  const node = TREE[dir]?.[name];
  if (!node?.content) notFound(file);
  const content = node.content(appOf(pod));
  return envelope({ content, size: content.length });
}

/** A file's bytes for a download in demo mode, as far as the demo knows them. */
export function demoPodFileBytes(pod: string, path: string): Blob {
  const file = clean(path);
  const at = file.lastIndexOf("/");
  const dir = file.slice(0, at) || "/";
  const name = file.slice(at + 1);
  const uploaded = uploadsIn(pod, dir)?.get(name);
  const content = uploaded ? uploaded.content : TREE[dir]?.[name]?.content?.(appOf(pod));
  if (content === undefined) {
    throw new ApiError(404, "Not Found", { error: "not_found", message: "The demo has no copy of this file to download." });
  }
  return new Blob([content], { type: "application/octet-stream" });
}

/** The text of a file the preview could show: UTF-8 without NUL, up to 1 MiB. */
async function previewText(file: File): Promise<string | undefined> {
  if (file.size > 1 << 20) return undefined;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("The upload was canceled.", "AbortError"));
    }, { once: true });
  });
}

/**
 * An upload in demo mode, answered as the server would: 404 for a
 * directory that isn't there, 409 for a name that is. It takes about a
 * second, so its progress shows.
 */
/** The demo's answer to an upload's check (POST …/files/upload?check=true). */
export function checkDemoUpload(target: UploadTarget, name: string, overwrite: boolean): void {
  const dir = clean(target.dir);
  if (!isDir(dir, target.pod)) throw new ApiError(404, "Not Found", { error: "not_found", message: `${dir} does not exist in the container.` });
  const inImage = TREE[dir]?.[name];
  if (inImage?.type === "directory") {
    throw new ApiError(409, "Conflict", { error: "conflict", message: `There is a directory named ${name} in ${dir}. Rename the file to upload it.` });
  }
  if ((inImage || uploadsIn(target.pod, dir)?.has(name)) && !overwrite) {
    throw new ApiError(409, "Conflict", { error: "already_exists", message: `${name} already exists in ${dir}.` });
  }
}

export async function uploadDemoPodFile(target: UploadTarget, file: File, { overwrite = false, signal, onProgress }: UploadOptions): Promise<void> {
  checkDemoUpload(target, file.name, overwrite);
  const dir = clean(target.dir);
  for (let step = 1; step <= 10; step++) {
    await wait(90, signal);
    onProgress?.(Math.round((file.size * step) / 10));
  }
  const content = await previewText(file);
  const key = `${target.pod}\n${dir}`;
  const uploads = UPLOADS.get(key) ?? new Map<string, Uploaded>();
  uploads.set(file.name, { size: file.size, at: new Date().toISOString(), content });
  UPLOADS.set(key, uploads);
}
