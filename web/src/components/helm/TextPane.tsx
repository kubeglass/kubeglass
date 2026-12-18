// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Check, Copy, type LucideIcon } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { kubeToast } from "@/components/notifications/Toast";
import { SearchInput } from "@/components/ui/SearchInput";
import { t } from "@/i18n";
import { writeClipboard } from "@/lib/clipboard";

/**
 * Read-only text (values, notes, a manifest) with copy and, for long text, a
 * line filter. The text scrolls in its own box, which the keyboard can
 * focus to scroll it, at least 16rem tall however short the window.
 */
export const TextPane = memo(function TextPane({ text, label, searchable, copyLabel, emptyIcon: EmptyIcon, emptyText }: {
  text: string;
  /** What the text is, the scrolling box's name: "Manifest". */
  label: string;
  searchable?: { label: string; placeholder: string }; copyLabel: string; emptyIcon: LucideIcon; emptyText: string;
}) {
  const [search, setSearch] = useState("");
  const [copied, setCopied] = useState(false);
  const filtered = useMemo(() => {
    if (!search || !text) return text;
    const l = search.toLowerCase();
    return text.split("\n").filter(ln => ln.toLowerCase().includes(l)).join("\n");
  }, [text, search]);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleCopy = useCallback(() => { writeClipboard(text).then(() => { setCopied(true); if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current); copiedTimerRef.current = setTimeout(() => setCopied(false), 2000); }).catch(() => kubeToast.error(t("resourceList.copyFailed"))); }, [text]);

  useEffect(() => { return () => { if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current); }; }, []);

  if (!text) {return (
    <div className="py-12 text-center">
      <EmptyIcon className="w-8 h-8 text-content-tertiary/40 mx-auto mb-3" />
      <p className="text-sm text-content-tertiary">{emptyText}</p>
    </div>
  );}
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        {searchable ? (
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder={searchable.placeholder}
            className="text-xs"
            wrapperClassName="flex-1"
            aria-label={searchable.label}
          />
        ) : <div className="flex-1" />}
        <button className="kg-btn text-xs inline-flex items-center gap-1" onClick={handleCopy} aria-label={copyLabel}>
          {copied ? <Check className="w-3.5 h-3.5 text-status-success" /> : <Copy className="w-3.5 h-3.5" />}
          {copied ? t("common.copied") : t("common.copy")}
        </button>
      </div>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling box with no controls takes focus so the keyboard can scroll it (WCAG 2.1.1) */}
      <div tabIndex={0} role="region" aria-label={label} className="kg-card overflow-auto max-h-[max(16rem,calc(100dvh-480px))] focus-visible:outline-offset-[-2px]">
        <pre className="p-4 text-xs font-mono text-content-secondary whitespace-pre leading-relaxed">{filtered || t("helm.noMatchingLines")}</pre>
      </div>
    </div>
  );
});
