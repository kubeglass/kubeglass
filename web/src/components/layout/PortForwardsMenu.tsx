// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpDown, ExternalLink, List, Unplug } from "lucide-react";
import { memo } from "react";
import { useNavigate } from "react-router";

import { kubeToast } from "@/components/notifications/Toast";
import { DropdownMenu, type MenuItem } from "@/components/ui/DropdownMenu";
import { PORT_FORWARDS_PATH, type PortForward, portForwardURL, stopPortForward, usePortForwards } from "@/hooks/operations/usePortForwards";
import { t } from "@/i18n";

/** localhost:8080 → shop/web:80, as kubectl prints a forward. */
const forwardText = (f: PortForward) => /* i18n-ignore */ `localhost:${f.localPort} → ${f.namespace}/${f.service ?? f.pod}:${f.servicePort ?? f.remotePort}`;

/**
 * Top bar button listing running port forwards, each with open and stop,
 * and a link to the Port forwards page. A menu (ui/DropdownMenu): the
 * keyboard goes into it, the arrows move through it and Esc gives the
 * focus back to the button; each item names its forward.
 */
export const PortForwardsMenu = memo(function PortForwardsMenu() {
  const forwards = usePortForwards();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  if (forwards.length === 0) return null;
  const stop = async (id: string, localPort: number) => {
    try {
      await stopPortForward(queryClient, id);
      kubeToast.success(t("portForward.stoppedForwardOnLocalhost", { localPort: String(localPort) }));
    } catch (err) {
      kubeToast.apiError(t("portForward.failedToStopForward", { localPort: String(localPort) }), err);
    }
  };

  const items = (): MenuItem[] => [
    ...forwards.flatMap((f): MenuItem[] => [
      { label: t("portForward.openForwardInBrowser", { forward: forwardText(f) }), icon: <ExternalLink />, onClick: () => window.open(portForwardURL(f), "_blank", "noopener,noreferrer") },
      { label: t("portForward.stopForwardNamed", { forward: forwardText(f) }), icon: <Unplug />, variant: "danger", onClick: () => void stop(f.id, f.localPort) },
    ]),
    { type: "separator" },
    { label: t("portForward.allForwards"), icon: <List />, onClick: () => void navigate(PORT_FORWARDS_PATH) },
  ];

  return (
    <div className="hidden lg:block">
      <DropdownMenu
        items={items}
        trigger={
          <button
            type="button"
            className="flex items-center gap-1 text-accent font-medium hover:text-accent-hover transition-colors cursor-pointer"
            title={t("statusBar.portForwards", { count: forwards.length })}
            aria-label={t("statusBar.portForwards", { count: forwards.length })}
          >
            <ArrowUpDown className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span className="tabular-nums">{t("statusBar.portForwardsShort", { count: forwards.length })}</span>
          </button>
        }
      />
    </div>
  );
});
