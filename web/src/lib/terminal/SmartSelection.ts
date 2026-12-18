// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * SmartSelection - Configure xterm.js word selection behavior
 * for Kubernetes-aware double-click word selection.
 *
 * In Kubernetes contexts, resource names like
 * `nginx-deployment-abc123-xyz` or `my-app.v2.svc.cluster.local`
 * should be selected as a single word on double-click. This module
 * exposes word-separator presets and a helper to apply them.
 */
import type { Terminal } from "@xterm/xterm";

/**
 * Default word separators - standard programming boundaries.
 *
 * Characters treated as word boundaries (double-click stops here):
 *   space  tab  ( ) [ ] { } : " ' / @ * + = , ; < > ~ ` | ? & # $ ^ % ! . -
 *
 * This matches the default xterm.js word separator set.
 */
const DEFAULT_WORD_SEPARATORS = ` \t()[]{}:'"/@*+=,;<>~\`|?&#$^%!.-`;

/**
 * Kubernetes-aware word separators.
 *
 * Omits hyphens (`-`), dots (`.`), and underscores (`_`) so that
 * double-clicking selects entire Kubernetes resource names:
 *   - `nginx-deployment-abc123-xyz`   -> selected whole
 *   - `my-app.v2.svc.cluster.local`  -> selected whole
 *   - `kube_state_metrics`           -> selected whole
 *
 * Still splits on colons (`:`), slashes (`/`), brackets, and other
 * punctuation so that namespace/resource paths like
 * `default/nginx-deployment` split at `/`, and port mappings like
 * `8080:80` split at `:`.
 */
const KUBERNETES_WORD_SEPARATORS = ` \t()[]{}:'"/@*+=,;<>~\`|?&#$^%!`;

/** Configures word-selection boundaries on an xterm Terminal. `'kubernetes'` mode keeps hyphens/dots/underscores within words. */
export function configureSmartSelection(
  term: Terminal,
  mode: "default" | "kubernetes" = "default"
): void {
  const separators =
    mode === "kubernetes"
      ? KUBERNETES_WORD_SEPARATORS
      : DEFAULT_WORD_SEPARATORS;

  term.options.wordSeparator = separators;
}
