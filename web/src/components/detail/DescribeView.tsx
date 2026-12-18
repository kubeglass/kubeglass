// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The YAML tab's Describe view: kubectl describe's text, with a filter and copy. */
import { useQuery } from "@tanstack/react-query";
import { Check, Copy, Search } from "lucide-react";
import { memo, useMemo, useState } from "react";

import { Button, Tooltip } from "@/components/ui";
import { useResourceEvents } from "@/hooks/kube-query";
import { useCopyToClipboard } from "@/hooks/ui/useCopyToClipboard";
import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import { describeObject, PODS_STATUS_KINDS } from "@/lib/describe";
import { apiKindOf, eventsUID } from "@/lib/kube-objects";
import { type LabelSelector, selectorString } from "@/lib/selector";

import type { AnyKubeResource } from "./shared";

const NO_PODS: unknown[] = [];

export const DescribeView = memo(function DescribeView({ resource, namespace, name }: { resource: AnyKubeResource; namespace: string; name: string }) {
  const kind = apiKindOf(resource);
  // Only this object's, as kubectl describe lists them.
  const { data: events } = useResourceEvents(namespace, kind, name, { uid: eventsUID(resource) });
  // A StatefulSet's, ReplicaSet's or DaemonSet's Pods Status counts its pods, as kubectl does.
  const selector = selectorString((resource as { spec?: { selector?: LabelSelector } }).spec?.selector) ?? "";
  // Without a selector it selects no pods.
  const asked = !!kind && PODS_STATUS_KINDS.has(kind) && !!namespace && !!selector;
  const pods = useQuery({
    queryKey: ["describe-pods", namespace, selector],
    queryFn: async ({ signal }) => {
      const q = new URLSearchParams({ namespace, labelSelector: selector });
      return (await apiClient.get<{ data?: unknown[] }>(`/api/v1/objects/_core/v1/pods?${q.toString()}`, { signal }))?.data ?? [];
    },
    enabled: asked,
    staleTime: 10_000,
    retry: false,
  });
  const podsForStatus = !asked ? NO_PODS : pods.error && !pods.data ? null : pods.data;
  const text = useMemo(() => describeObject(resource, events, podsForStatus), [resource, events, podsForStatus]);
  const { copied, copy } = useCopyToClipboard(2000);
  const [filter, setFilter] = useState("");

  const filteredText = useMemo(() => {
    if (!filter.trim()) return text;
    const lc = filter.toLowerCase();
    return text.split("\n").filter((line) => line.toLowerCase().includes(lc)).join("\n");
  }, [text, filter]);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <div className="relative max-w-xs flex-1">
          <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-content-tertiary" aria-hidden />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t("resourceDetail.filterDescribeOutput")}
            aria-label={t("resourceDetail.filterDescribeOutput")}
            className="kg-input w-full pl-8 text-xs"
          />
        </div>
        <Tooltip content={copied ? t("resourceDetail.copied") : t("resourceDetail.copyDescribeOutput")}>
          <Button onClick={() => void copy(text)} size="xs" aria-label={copied ? t("resourceDetail.copied") : t("resourceDetail.copyDescribeOutput")} iconLeft={copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} />
        </Tooltip>
      </div>
      <pre
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll area with no controls takes focus so the keyboard can scroll it (WCAG 2.1.1)
        tabIndex={0}
        className="max-h-[clamp(400px,60vh,800px)] select-text overflow-auto whitespace-pre rounded-lg border border-border bg-surface-inset p-4 font-mono text-xs leading-relaxed"
      >
        {filteredText || (filter.trim() && text ? t("resourceDetail.noDescribeMatch", { filter: filter.trim() }) : t("resourceDetail.noDescribeOutputAvailable"))}
      </pre>
    </div>
  );
});
