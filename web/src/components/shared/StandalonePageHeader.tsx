// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import type { ReactNode } from "react";
import { memo } from "react";

import { cn } from "@/lib/utils";

interface StandalonePageHeaderProps {
  title: string;
  subtitle?: string;
  icon?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  supporting?: ReactNode;
  className?: string;
}

export const StandalonePageHeader = memo(function StandalonePageHeader({
  title,
  subtitle,
  icon,
  badge,
  actions,
  supporting,
  className,
}: StandalonePageHeaderProps) {
  return (
    <div className={cn("space-y-3", className)}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            {icon && (
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border text-content-secondary">
                {icon}
              </div>
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="kg-page-title text-balance">{title}</h1>
                {badge}
              </div>
              {subtitle && (
                <p className="mt-0.5 kg-text-body text-content-tertiary max-w-3xl">
                  {subtitle}
                </p>
              )}
            </div>
          </div>
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {supporting}
    </div>
  );
});
