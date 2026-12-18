// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { AlertTriangle, CheckCircle2, Clock, XCircle } from "lucide-react";
import { useEffect } from "react";
import { useSearchParams } from "react-router";

import { BrandHexagon } from "@/components/brand/BrandHexagon";
import { I18nProvider, t } from "@/i18n";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

type Result = "ok" | "failed" | "invalid" | "expired";

const LOOK: Record<Result, { icon: typeof CheckCircle2; tone: string }> = {
  ok: { icon: CheckCircle2, tone: "text-status-success" },
  failed: { icon: XCircle, tone: "text-status-error" },
  invalid: { icon: AlertTriangle, tone: "text-status-warning" },
  expired: { icon: Clock, tone: "text-status-warning" },
};

/**
 * The page the identity provider's tab shows once Add cluster › SSO has
 * signed in there: how it went, and that the KubeGlass tab it started in
 * connects the clusters. It is outside the app shell, like the sign-in page.
 */
export function SSODoneScreen() {
  const locale = useAppStore((s) => s.locale);
  return (
    <I18nProvider locale={locale}>
      <SSODone />
    </I18nProvider>
  );
}

function SSODone() {
  const [params] = useSearchParams();
  const asked = params.get("result");
  const result: Result = asked === "ok" || asked === "failed" || asked === "expired" ? asked : "invalid";
  const error = params.get("error") ?? "";
  // The sentence ends after it.
  const detail = (params.get("detail") ?? "").trim().replace(/\.+$/, "");
  const title = t(`connect.ssoDone.${result}Title`);
  useEffect(() => {
    document.title = `${title} - KubeGlass`;
  }, [title]);
  const { icon: Icon, tone } = LOOK[result];
  return (
    <main className="flex min-h-dvh items-center justify-center bg-surface-secondary px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2.5">
          <BrandHexagon className="h-8 w-8" pulse={false} />
          <span className="kg-page-title text-content">KubeGlass</span>
        </div>
        <section className="kg-card-flat space-y-3 p-6 text-center sm:p-8" aria-labelledby="sso-done-heading">
          <Icon className={cn("mx-auto size-8", tone)} aria-hidden="true" />
          <h1 id="sso-done-heading" className="kg-page-title text-content">{title}</h1>
          <p className="kg-text-body text-content-secondary" role={result === "ok" ? "status" : "alert"}>
            {result !== "failed" ? t(`connect.ssoDone.${result}`)
              : error ? t("connect.ssoDone.failed", { error: detail ? `${error}: ${detail}` : error })
                : t("connect.ssoDone.failedNoError")}
          </p>
        </section>
      </div>
    </main>
  );
}
