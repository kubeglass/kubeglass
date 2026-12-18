// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The containers of a pod to open a shell in, when it has several and names
 * no default: each with whether it runs, the annotated default marked. The
 * list is one Tab stop; the arrow keys, Home and End move in it.
 */
import { Container } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";

export interface ContainerOption {
  name: string;
  isDefault?: boolean;
  running?: boolean;
}

export function ContainerList({ containers, onPick, takeFocus = false, label }: {
  containers: readonly ContainerOption[];
  onPick: (name: string) => void;
  /** Focus the default container, else the first, as it appears: the user came to pick one. */
  takeFocus?: boolean;
  label: string;
}) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const start = Math.max(0, containers.findIndex((c) => c.isDefault));
  // One Tab stop: the container the arrow keys are on.
  const [current, setCurrent] = useState(start);
  const at = Math.min(current, containers.length - 1);
  useEffect(() => {
    if (takeFocus) buttons.current[start]?.focus();
  }, [takeFocus, start]);
  const move = (to: number) => {
    const n = containers.length;
    const i = ((to % n) + n) % n;
    setCurrent(i);
    buttons.current[i]?.focus();
  };
  const onKeyDown = (e: KeyboardEvent, i: number) => {
    const to = e.key === "ArrowDown" ? i + 1 : e.key === "ArrowUp" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? containers.length - 1 : undefined;
    if (to === undefined) return;
    e.preventDefault();
    move(to);
  };
  return (
    <ul className="space-y-0.5" aria-label={label}>
      {containers.map((c, i) => (
        <li key={c.name}>
          <button
            ref={(el) => { buttons.current[i] = el; }}
            type="button"
            tabIndex={i === at ? 0 : -1}
            onClick={() => onPick(c.name)}
            onFocus={() => setCurrent(i)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className="group flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-left transition-colors hover:bg-surface-inset focus-visible:bg-surface-inset"
          >
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", c.running === false ? "bg-status-warning" : "bg-status-success")} />
            <Container className="size-3.5 shrink-0 text-content-tertiary group-hover:text-accent" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-content group-hover:text-accent">{c.name}</span>
            {c.isDefault && <span className="shrink-0 rounded bg-surface-inset px-1.5 py-px kg-text-small text-content-secondary">{t("containerChoice.default")}</span>}
            {c.running === false && <span className="shrink-0 kg-text-small text-status-warning">{t("containerChoice.notRunning")}</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}
