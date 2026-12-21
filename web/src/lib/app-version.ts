// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The version of KubeGlass, as the binary that serves the page says it:
 * the server writes it into index.html (<meta name="kubeglass-version">,
 * internal/frontend Index) from the version its build stamped on it. The
 * binary embeds the UI it serves, so the two can't disagree, as a version
 * baked into the UI's own build could when the Makefile, the Dockerfile
 * and the release workflow each had to pass it on. Where no binary served
 * the page (the Vite dev server, the static demo) it is "dev".
 */

/** The version in the page's meta tag, or "dev" without one. */
export function readAppVersion(doc: Pick<Document, "querySelector"> | undefined): string {
  return doc?.querySelector('meta[name="kubeglass-version"]')?.getAttribute("content")?.trim() || "dev";
}

export const APP_VERSION: string = readAppVersion(typeof document === "undefined" ? undefined : document);

/**
 * Whether version is a release, which What's new is shown for: v1.4.0 or
 * v1.5.0-rc.1, not "dev", a commit, or a build between tags as git
 * describe names it (v1.4.0-3-gabc1234, v1.4.0-dirty).
 */
export function isRelease(version: string): boolean {
  // A pre-release's numbers: the first with a dot or without (rc1, rc.1),
  // each after it with a dot, so a run of digits is read one way only.
  return /^v?\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)(?:\.?\d+)?(?:\.\d+)*)?$/.test(version);
}
