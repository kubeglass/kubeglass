// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Info, LogIn } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useSearchParams } from "react-router";

import { BrandHexagon } from "@/components/brand/BrandHexagon";
import { Button } from "@/components/ui/Button";
import { InlineError } from "@/components/ui/InlineError";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { I18nProvider, t } from "@/i18n";
import {
  type AuthSession,
  currentPath,
  forgetSignInRedirect,
  isSignInErrorCode,
  loginHref,
  safeNext,
  type SignInProblem,
  signInWithToken,
  takeSignedOut,
} from "@/lib/auth";
import { withBase } from "@/lib/base-path";
import { leaveForApp } from "@/lib/unload-guard";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

const HELP_URL = "https://kubeglass.com/docs/guides/sign-in/";

/** The message for an error code from the server, naming the provider. */
function errorMessage(code: string, provider: string, fallback?: string): string {
  if (isSignInErrorCode(code)) return t(`signIn.errors.${code}`, { provider });
  return fallback ?? t("signIn.errors.unknown");
}

/**
 * The sign-in page for auth modes "oidc" and "token". It is outside the app
 * shell: nothing else loads until the person is signed in. After signing in
 * the browser returns to the page in ?next=.
 */
export function SignInScreen({ session, problem = null, inDialog = false }: {
  session: AuthSession;
  problem?: SignInProblem | null;
  /** Shown in SignInProblemDialog, over the app, rather than as the page. */
  inDialog?: boolean;
}) {
  const locale = useAppStore((s) => s.locale);
  return (
    <I18nProvider locale={locale}>
      <SignInContent session={session} problem={problem ?? (session.cookieConflict ? "cookie_conflict" : null)} inDialog={inDialog} />
    </I18nProvider>
  );
}

/**
 * The sign-in page's advice for a sign-in problem, as a full-screen dialog
 * over the app. The app stays mounted behind it, inert, so unsaved edits and
 * uploads in flight keep their place, and reloading after deleting the
 * cookies goes through their usual warnings before the page leaves.
 * Everything else on the page (the app and what it shows in portals:
 * dialogs, toasts) is made inert and hidden from assistive technology while
 * the dialog is open, and the focus moves into it.
 */
export function SignInProblemDialog({ session, problem }: { session: AuthSession; problem: SignInProblem }) {
  const trapRef = useFocusTrap<HTMLDivElement>(true);
  useLayoutEffect(() => {
    const dialog = trapRef.current;
    if (!dialog) return;
    const changed = new Map<Element, string | null>();
    const hide = (el: Element) => {
      if (el === dialog || changed.has(el) || el.hasAttribute("inert")) return;
      changed.set(el, el.getAttribute("aria-hidden"));
      el.setAttribute("inert", "");
      el.setAttribute("aria-hidden", "true");
    };
    for (const el of Array.from(document.body.children)) hide(el);
    // What the app adds to the page later (a toast) is behind the dialog too.
    const added = new MutationObserver((records) => {
      for (const r of records) for (const node of Array.from(r.addedNodes)) if (node instanceof Element) hide(node);
    });
    added.observe(document.body, { childList: true });
    return () => {
      added.disconnect();
      for (const [el, ariaHidden] of changed) {
        el.removeAttribute("inert");
        if (ariaHidden === null) el.removeAttribute("aria-hidden");
        else el.setAttribute("aria-hidden", ariaHidden);
      }
    };
  }, [trapRef]);
  return createPortal(
    <div ref={trapRef} role="dialog" aria-modal="true" aria-labelledby="sign-in-heading" className="fixed inset-0 z-[9999] overflow-y-auto bg-surface-secondary">
      <SignInScreen session={session} problem={problem} inDialog />
    </div>,
    document.body,
  );
}

function SignInContent({ session, problem, inDialog }: { session: AuthSession; problem: SignInProblem | null; inDialog: boolean }) {
  const [params] = useSearchParams();
  // Shown in place of a page (a sign-in problem), it returns to that page.
  const next = safeNext(params.get("next") ?? (problem ? currentPath() : null));
  const errorCode = params.get("error");
  // Read once: a reload of this page shouldn't keep saying it.
  const [signedOut] = useState(takeSignedOut);
  const provider = session.provider || t("signIn.yourProvider");
  const oidc = session.mode === "oidc";
  // oidc mode without a redirect URI: only bearer tokens work, and there is
  // nothing to sign in with here.
  const notSetUp = session.browserSignIn === false;

  // Signed out here, a real sign-in follows: a refusal after it is no loop.
  const needsSignIn = !session.signedIn;
  useEffect(() => {
    if (needsSignIn) forgetSignInRedirect();
  }, [needsSignIn]);

  // index.html has a <title> already, which a rendered <title> would follow.
  const title = `${t("signIn.title")} - KubeGlass`;
  useEffect(() => {
    document.title = title;
  }, [title]);

  let notice: string | null = null;
  if (params.get("reason") === "expired") notice = t("signIn.sessionEnded");
  else if (signedOut === "elsewhere") notice = t("signIn.signedOutElsewhere");
  else if (signedOut) notice = t("signIn.signedOut");

  // The page's main landmark; inside the dialog, a plain box.
  const Shell = inDialog ? "div" : "main";
  return (
    <Shell className={cn("flex items-center justify-center bg-surface-secondary px-4 py-10", inDialog ? "min-h-full" : "min-h-dvh")}>
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2.5">
          <BrandHexagon className="h-8 w-8" pulse={false} />
          <span className="kg-page-title text-content">KubeGlass</span>
        </div>

        <section className="kg-card-flat space-y-5 p-6 sm:p-8" aria-labelledby="sign-in-heading">
          <header className="space-y-1">
            <h1 id="sign-in-heading" className="kg-page-title text-content">{t("signIn.heading")}</h1>
            {!notSetUp && (
              <p className="kg-text-body text-content-secondary">
                {oidc ? t("signIn.oidcIntro", { provider }) : t("signIn.tokenIntro")}
              </p>
            )}
          </header>

          {notice && (
            <p role="status" className="flex items-start gap-2 rounded-lg bg-status-info-muted px-3 py-2 kg-text-body text-content">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-status-info" aria-hidden="true" />
              {notice}
            </p>
          )}
          {problem && <InlineError message={problem === "cookie_conflict" ? t("signIn.cookieConflict") : t("signIn.signInLoop")} compact />}
          {errorCode && <InlineError message={errorMessage(errorCode, provider)} compact />}

          {notSetUp ? (
            <div role="status" className="space-y-2">
              <p className="kg-text-body text-content">{t("signIn.notSetUp")}</p>
              <p className="kg-text-body text-content-secondary">{t("signIn.notSetUpHelp")}</p>
            </div>
          ) : oidc ? (
            <OIDCSignIn provider={provider} next={next} />
          ) : (
            <TokenSignIn next={next} />
          )}
        </section>

        <p className="mt-4 text-center kg-text-small text-content-tertiary">
          <a href={HELP_URL} target="_blank" rel="noopener noreferrer" className="underline-offset-2 hover:text-content hover:underline">
            {t("signIn.help")}
          </a>
        </p>
      </div>
    </Shell>
  );
}

/** One button: a link to /auth/login, which goes on to the provider. */
function OIDCSignIn({ provider, next }: { provider: string; next: string }) {
  return (
    <a
      href={loginHref(next)}
      className={cn("kg-btn-primary", "min-h-9 w-full justify-center gap-2 px-4 py-0 text-sm")}
    >
      <LogIn className="h-4 w-4" aria-hidden="true" />
      {t("signIn.withProvider", { provider })}
    </a>
  );
}

/** A pasted Kubernetes token, checked by the server against the cluster. */
function TokenSignIn({ next }: { next: string }) {
  const id = useId();
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async () => {
    if (!token.trim()) {
      setError(t("signIn.errors.empty"));
      return;
    }
    setPending(true);
    setError(null);
    const result = await signInWithToken(token);
    if (result.ok) {
      leaveForApp();
      window.location.assign(withBase(next));
      return;
    }
    setPending(false);
    setError(errorMessage(result.code, "", result.message));
  };

  return (
    <form
      className="space-y-3"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="space-y-1">
        <label htmlFor={`${id}-token`} className="kg-section-title text-content">{t("signIn.tokenLabel")}</label>
        <textarea
          id={`${id}-token`}
          name="token"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          // A token is one line: Enter signs in, as in a text field. The box wraps it so it can be read.
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            e.currentTarget.form?.requestSubmit();
          }}
          rows={4}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-describedby={`${id}-help`}
          aria-invalid={error ? true : undefined}
          className={cn("kg-input w-full resize-y break-all font-mono kg-text-mono", error && "border-status-error")}
        />
        <p id={`${id}-help`} className="kg-text-small text-content-tertiary">
          {t("signIn.tokenHelp")}
        </p>
      </div>
      {error && <InlineError message={error} compact />}
      <Button type="submit" variant="primary" size="lg" loading={pending} className="w-full justify-center">
        {pending ? t("signIn.signingIn") : t("signIn.submit")}
      </Button>
    </form>
  );
}
