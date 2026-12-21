// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Window events that open a part of the shell from anywhere, such as a palette command. */

/** Opens the impersonation dialog (ImpersonationBanner). */
export const OPEN_IMPERSONATE_EVENT = "kubeglass:impersonate";

/** Opens the cluster switcher, as ⌘⇧K does (TopBar). */
export const OPEN_CLUSTER_SWITCHER_EVENT = "kubeglass:open-cluster-switcher";

/** Opens the dialog that says how to update KubeGlass (UpdateDialogHost). */
export const OPEN_UPDATE_EVENT = "kubeglass:open-update";

/**
 * Opens the update dialog from anywhere. It lives here, not with the dialog,
 * so the places that open it don't pull the dialog into the main bundle.
 */
export function openUpdateDialog(): void {
  window.dispatchEvent(new Event(OPEN_UPDATE_EVENT));
}
