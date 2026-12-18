// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { type Mutation, MutationCache, type MutationObserver } from "@tanstack/react-query";

import { kubeToast } from "@/components/notifications/Toast";
import { t } from "@/i18n";

/**
 * The app's mutation cache: a failed mutation says so in a toast, unless
 * its hook's callers say what failed themselves, in a toast or by the
 * form. Otherwise one failure shows two toasts, "Something went wrong" and
 * the caller's. The hook says which in meta.handlesOwnErrors:
 *
 * - "while-shown", for a change whose callers say what failed only while
 *   they are on screen (a message by the form, mutate's onError, which
 *   runs only while its component is mounted): once they have gone, this
 *   toast says it, since a change that failed unseen leaves the cluster
 *   other than the user thinks.
 * - true, for a read, and for a change whose callers say it in every case
 *   (mutateAsync with a catch, which runs after the page has gone): this
 *   toast never shows. A read's page shows its errors, and once the page
 *   is gone its failure needs no word.
 */
export function appMutationCache(): MutationCache {
  // The observers of each mutation. One is shown while it has listeners: a
  // mounted component's. One whose component has gone may still start a
  // mutation (mutateAsync from an unmounted dialog), and then shows nothing.
  const observers = new WeakMap<Mutation<unknown, unknown, unknown, unknown>, Set<MutationObserver<unknown, unknown, unknown, unknown>>>();
  const shown = (mutation: Mutation<unknown, unknown, unknown, unknown>) => [...(observers.get(mutation) ?? [])].some((o) => o.hasListeners());
  const cache = new MutationCache({
    onError: (error, _variables, _context, mutation) => {
      const own = mutation.meta?.handlesOwnErrors;
      if (own === true || (own === "while-shown" && shown(mutation))) return;
      kubeToast.apiError(t("app.unexpectedError"), error);
    },
  });
  cache.subscribe((event) => {
    if (event.type === "observerAdded") {
      const set = observers.get(event.mutation) ?? new Set();
      set.add(event.observer);
      observers.set(event.mutation, set);
    } else if (event.type === "observerRemoved") {
      observers.get(event.mutation)?.delete(event.observer);
    }
  });
  return cache;
}
