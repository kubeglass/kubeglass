// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a page that follows the namespace picker says when it found nothing
 * in the namespace picked: that nothing is there, naming the namespace,
 * and All namespaces, as the resource lists say it. Without a namespace a
 * page says in its own words why the cluster has none.
 */
import { ListMessage } from "@/components/data-list/parts";
import { Button } from "@/components/ui/Button";
import { t } from "@/i18n";
import { useAppStore } from "@/stores/appStore";

export function NamespaceEmptyState({ title, body }: { title: string; body?: string }) {
  const setCurrentNamespace = useAppStore((s) => s.setCurrentNamespace);
  return (
    <ListMessage
      title={title}
      body={body}
      action={<Button size="sm" onClick={() => setCurrentNamespace("all")}>{t("resourceList.allNamespaces")}</Button>}
    />
  );
}

/** The namespace picked in the top bar, or undefined for all of them. */
export function usePickedNamespace(): string | undefined {
  const ns = useAppStore((s) => s.currentNamespace);
  return ns && ns !== "all" ? ns : undefined;
}
