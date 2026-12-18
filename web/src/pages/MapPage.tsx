// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The Map tab of Applications: the map of the namespace picked in the top bar, or of the cluster. */
import { MapView } from "@/components/map/MapView";
import { t } from "@/i18n";
import { useAppStore } from "@/stores/appStore";

export default function MapPage() {
  const current = useAppStore((s) => s.currentNamespace);
  const setNamespace = useAppStore((s) => s.setCurrentNamespace);
  const namespace = current === "all" ? "" : current;
  return (
    <MapView
      className="h-full min-h-[30rem]"
      namespace={namespace}
      scopeLabel={namespace || t("map.allNamespaces")}
      onAllNamespaces={() => setNamespace("all")}
    />
  );
}
