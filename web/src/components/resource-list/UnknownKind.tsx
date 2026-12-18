// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a /resources address shows when the registry doesn't know its kind.
 * Until discovery has answered only the built-in kinds are known, so a
 * custom kind waits for it; when discovery failed (or answered without a
 * single kind, as the server does when it couldn't ask the cluster) the
 * page says so with Try again instead of waiting for ever.
 */
import { Link } from "react-router";

import { ListErrorPanel, StaleNotice } from "@/components/data-list/states";
import { useAPIGroups } from "@/hooks/kube-query/resource-hooks";
import { t } from "@/i18n";
import { RESOURCES_PATH } from "@/kinds/paths";
import { useKindRegistry } from "@/kinds/useKindRegistry";

interface DiscoveryState {
  /** Discovery hasn't answered yet. */
  pending: boolean;
  /** Why the registry has only the built-in kinds, once discovery has failed or come back empty. */
  error?: unknown;
  retry: () => void;
}

/** Whether the registry knows the cluster's own kinds, and if not, why. */
export function useDiscoveryState(): DiscoveryState {
  const registry = useKindRegistry();
  const groups = useAPIGroups();
  const retry = () => void groups.refetch();
  if (registry.discovered) return { pending: false, retry };
  // A first failure shows at once; the retry after it runs behind the message.
  const failure = groups.error ?? groups.failureReason;
  if (failure) return { pending: false, error: failure, retry };
  if (groups.isPending) return { pending: true, retry };
  return { pending: false, error: t("resourceList.discoveryEmpty"), retry };
}

export function UnknownKind({ kindName }: { kindName: string }) {
  const discovery = useDiscoveryState();
  if (discovery.pending) return <div role="status" className="p-6 text-sm text-content-secondary">{t("resourceList.loading")}</div>;
  if (discovery.error !== undefined) {
    return <ListErrorPanel title={t("resourceList.discoveryFailedTitle", { kind: kindName })} error={{ error: discovery.error, onRetry: discovery.retry }} />;
  }
  return (
    <div className="mx-auto max-w-lg p-10 text-center">
      <h1 className="text-lg font-semibold text-content">{t("resourceList.unknownKindTitle", { kind: kindName })}</h1>
      <p className="mt-2 text-sm text-content-secondary">{t("resourceList.unknownKindBody")}</p>
      <Link to={RESOURCES_PATH} className="mt-4 inline-block text-sm text-content-link hover:underline">{t("resourceList.allKinds")}</Link>
    </div>
  );
}

/** Over a list of kinds that has only the built-in ones because discovery failed. */
export function DiscoveryNotice() {
  const discovery = useDiscoveryState();
  if (discovery.error === undefined) return null;
  return <StaleNotice title={t("resourceList.builtinOnly")} error={{ error: discovery.error, onRetry: discovery.retry }} />;
}
