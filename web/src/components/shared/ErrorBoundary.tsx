// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Three-tier error boundary: app-level, route-level, and section-level isolation. */
import { AlertTriangle, Bug, ChevronDown, ChevronUp, ClipboardCopy, RotateCcw } from "lucide-react";
import { Component, type ReactNode } from "react";
import { useLocation } from "react-router";

import { Button } from "@/components/ui";
import { Tooltip } from "@/components/ui";
import { t } from "@/i18n";
import { withBase } from "@/lib/base-path";
import { writeClipboard } from "@/lib/clipboard";
import { formatErrorForIssue } from "@/lib/utils";
/** Derive a user-friendly hint from common runtime error patterns. */
function friendlyHint(error: Error | null): string | null {
  if (!error) return null;
  const msg = error.message;
  if (/is not iterable/i.test(msg)) {
    return t("errorBoundary.theServerReturnedUnexpected");
  }
  if (/reading 'slice'|reading "slice"/i.test(msg)) {
    return t("errorBoundary.aListOrTrace");
  }
  if (/reading 'find'|reading "find"/i.test(msg)) {
    return t("errorBoundary.aCollectionThePage");
  }
  if (/cannot read propert/i.test(msg) || /is not a function/i.test(msg) || /undefined is not an object/i.test(msg)) {
    return t("errorBoundary.aDataFieldThe");
  }
  if (isChunkError(error) || /chunk|loading|dynamically imported/i.test(msg)) {
    return t("errorBoundary.theAppCodeFailed");
  }
  if (/network|fetch|abort|timeout/i.test(msg)) {
    return t("errorBoundary.aNetworkRequestFailed");
  }
  if (/quota|storage/i.test(msg)) {
    return t("errorBoundary.browserStorageIsFull");
  }
  return null;
}

/**
 * Code the page needed didn't load, as each browser says it, or Vite's
 * preload helper: after an update the old files are gone from the server,
 * and React.lazy keeps the failed import, so only a reload can help.
 */
export function isChunkError(error: Error | null): boolean {
  return !!error && /dynamically imported module|Importing a module script failed|ChunkLoadError|Loading chunk \S+ failed|Unable to preload CSS/i.test(error.message);
}

/** Errors that are likely transient and worth auto-retrying; not code that didn't load, which a retry can't bring. */
function isTransientError(error: Error | null): boolean {
  if (!error || isChunkError(error)) return false;
  const msg = error.message;
  return /is not iterable|cannot read propert|is not a function|undefined is not an object|network|fetch|abort|timeout/i.test(msg);
}

const reloadPage = () => window.location.reload();

/** Maximum number of automatic recovery attempts before showing error UI. */
const MAX_AUTO_RETRIES = 3;
/** Delay between auto-retries (doubles each attempt). */
const BASE_RETRY_DELAY_MS = 1000;

/** The dashboard, under the base path (/demo/ in the demo). */
const HOME = withBase("/");

interface Props {
  children: ReactNode;
  /** Optional custom fallback UI rendered in place of the error card. */
  fallback?: ReactNode;
}

interface SectionProps extends Props {
  /** Display name shown in the error fallback so users know which section crashed. */
  name?: string;
  /** Number of automatic retries for transient errors before showing error UI (default: 3). */
  maxRetries?: number;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: string;
  showDetails: boolean;
}

interface SectionState extends State {
  retryCount: number;
  isAutoRetrying: boolean;
}

/**
 * Top-level error boundary.
 *
 * Catches _any_ error thrown during rendering, lifecycle methods, or
 * constructors of its descendants. Renders a full-page error card with
 * details and recovery options.
 *
 * "Try Again" resets internal state and re-mounts children;
 * "Reload Page" triggers a full `window.location.reload()`.
 */
export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null, errorInfo: "", showDetails: false };
  }

  static getDerivedStateFromError(error: unknown): Partial<State> {
    const normalized =
      error instanceof Error
        ? error
        : new Error(typeof error === "string" ? error : "Non-Error value thrown");
    return { hasError: true, error: normalized };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    this.setState({ errorInfo: info.componentStack ?? "" });
    // In production, report to an error tracking service (e.g. Sentry)
    console.error("[KubeGlass] Uncaught error:", error, info);
  }

  /** Reset component state and re-mount children. */
  handleReset = () => {
    this.setState({ hasError: false, error: null, errorInfo: "", showDetails: false });
  };

  /** Hard-reload the browser tab. */
  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      // null too: nothing in its place.
      if (this.props.fallback !== undefined) return this.props.fallback;

      return (
        <div className="flex items-center justify-center min-h-[400px] p-8" role="alert">
          <div className="max-w-lg w-full space-y-4">
            {/* Icon */}
            <div className="flex justify-center">
              <div className="w-16 h-16 rounded-2xl bg-status-error-muted flex items-center justify-center">
                <AlertTriangle className="w-8 h-8 text-status-error" />
              </div>
            </div>

            {/* Message */}
            <div className="text-center space-y-2">
              <h2 className="text-lg font-semibold text-content">
                {t("errorBoundary.thisViewHitA")}
              </h2>
              <p className="text-sm text-content-secondary">
                {friendlyHint(this.state.error) ??
                  t("errorBoundary.somethingUnexpectedHappenedWhile")}
              </p>
              {this.state.error && (
                <p className="text-xs font-mono text-content-tertiary bg-surface-inset rounded-lg px-3 py-2 max-w-md mx-auto break-words">
                  {this.state.error.message}
                </p>
              )}
            </div>

            {/* Actions: for code that didn't load, only a reload works. */}
            <div className="flex items-center justify-center gap-3">
              {isChunkError(this.state.error) ? (
                <Button onClick={this.handleReload} variant="primary" iconLeft={<RotateCcw className="w-4 h-4" />}>
                  {t("errorBoundary.reloadPage")}
                </Button>
              ) : (
                <>
                  <Button
                    onClick={this.handleReset}
                    variant="primary"
                    iconLeft={<RotateCcw className="w-4 h-4" />}
                  >
                    {t("errorBoundary.tryAgain")}
                  </Button>
                  <Button
                    onClick={this.handleReload}
                  >
                    {t("errorBoundary.reloadPage")}
                  </Button>
                </>
              )}
              {this.state.error && (
                <Tooltip content={t("errorBoundary.copyErrorDetailsForTip")}>
                <Button
                  onClick={() => {
                    const report = formatErrorForIssue(this.state.error);
                    void writeClipboard(report).catch(() => undefined); // the error and its stack are on screen to select
                  }}
                  iconLeft={<ClipboardCopy className="w-4 h-4" />}
                >
                  {t("errorBoundary.copyForIssue")}
                </Button>
                </Tooltip>
              )}
            </div>

            {/* Structured error reference - always visible so users can report bugs */}
            {this.state.error && (() => {
              const err = this.state.error as { requestId?: string; source?: string; errorCode?: string; detail?: string };
              if (!err.requestId && !err.source) return null;
              return (
                <div className="text-center text-xs text-content-tertiary space-y-0.5">
                  {err.requestId && <p>{t("errorBoundary.requestId")} <code className="font-mono text-content-secondary">{err.requestId}</code></p>}
                  {err.source && <p>{t("errorBoundary.source")} <code className="font-mono text-content-secondary">{err.source}</code></p>}
                  {err.errorCode && <p>{t("errorBoundary.error")} <code className="font-mono text-content-secondary">{err.errorCode}</code></p>}
                </div>
              );
            })()}

            {/* Error details (collapsible) - only in development to avoid leaking internal paths */}
            {this.state.error && import.meta.env.DEV && (
              <div className="kg-card-flat overflow-hidden">
                <button
                  onClick={() => this.setState((s) => ({ showDetails: !s.showDetails }))}
                  className="w-full flex items-center gap-2 px-4 py-3 text-xs text-content-tertiary hover:text-content-secondary transition-colors cursor-pointer"
                >
                  <Bug className="w-3.5 h-3.5" />
                  <span className="font-medium">{t("errorBoundary.errorDetails")}</span>
                  <span className="flex-1" />
                  {this.state.showDetails ? (
                    <ChevronUp className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" />
                  )}
                </button>
                {this.state.showDetails && (
                  <div className="px-4 pb-4 space-y-2">
                    <div className="text-xs font-mono text-status-error bg-status-error-muted rounded-lg p-3 overflow-x-auto">
                      {this.state.error.message}
                    </div>
                    {this.state.error.stack && (
                      <details className="text-xs font-mono text-content-tertiary">
                        <summary className="cursor-pointer hover:text-content-secondary">
                          {t("errorBoundary.stackTrace")}
                        </summary>
                        <pre className="mt-2 p-2 bg-surface-inset rounded overflow-x-auto whitespace-pre-wrap">
                          {this.state.error.stack}
                        </pre>
                      </details>
                    )}
                    {this.state.errorInfo && (
                      <details className="text-xs font-mono text-content-tertiary">
                        <summary className="cursor-pointer hover:text-content-secondary">
                          {t("errorBoundary.componentStack")}
                        </summary>
                        <pre className="mt-2 p-2 bg-surface-inset rounded overflow-x-auto whitespace-pre-wrap">
                          {this.state.errorInfo}
                        </pre>
                      </details>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

/**
 * Leaves its children out when their code didn't load (isChunkError, after
 * an update), so the app goes on without one overlay; any other error goes
 * on to the boundary above, as if this one weren't there, rather than
 * hiding a broken bell or undo toast for the rest of the session.
 */
export class MissingCodeBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (isChunkError(error)) return null;
    throw error;
  }
}

/** Props extended with a reset key for automatic error recovery on navigation. */
interface RouteProps extends Props {
  resetKey?: string;
}

/**
 * Per-route error boundary.
 *
 * Isolates failures to a single route so the application shell
 * (sidebar, top-bar, status-bar) remains interactive. Shows a
 * compact error message with Retry and Dashboard links.
 */
class RouteErrorBoundaryInner extends Component<RouteProps, State> {
  constructor(props: RouteProps) {
    super(props);
    this.state = { hasError: false, error: null, errorInfo: "", showDetails: false };
  }

  static getDerivedStateFromError(error: unknown): Partial<State> {
    const normalized =
      error instanceof Error
        ? error
        : new Error(typeof error === "string" ? error : "Non-Error value thrown");
    return { hasError: true, error: normalized };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("[KubeGlass] Route error:", error, info);
  }

  componentDidUpdate(prevProps: RouteProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null, errorInfo: "", showDetails: false });
    }
  }

  /** Reset boundary state and re-render children. */
  handleRetry = () => {
    this.setState({ hasError: false, error: null, errorInfo: "", showDetails: false });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex flex-col items-center justify-center min-h-[300px] gap-4 p-8" role="alert">
          <div className="w-12 h-12 rounded-xl bg-status-error-muted flex items-center justify-center">
            <AlertTriangle className="w-6 h-6 text-status-error" />
          </div>
          <div className="text-center space-y-1">
            <h3 className="text-sm font-semibold text-content">{t("errorBoundary.thisPageCouldnT")}</h3>
            <p className="text-xs text-content-secondary max-w-sm">
              {friendlyHint(this.state.error) ?? t("errorBoundary.somethingUnexpectedHappenedYou")}
            </p>
            {this.state.error && (
              <p className="text-xs font-mono text-content-tertiary bg-surface-inset rounded-lg px-3 py-1.5 max-w-md mx-auto break-words mt-2">
                {this.state.error.message}
              </p>
            )}
          </div>
          <div className="flex items-center gap-3">
            {/* Code that didn't load stays failed in React.lazy: Retry can't bring it, a reload can. */}
            <Button
              onClick={isChunkError(this.state.error) ? reloadPage : this.handleRetry}
              variant="primary"
              iconLeft={<RotateCcw className="w-3.5 h-3.5" />}
            >
              {isChunkError(this.state.error) ? t("errorBoundary.reloadPage") : t("errorBoundary.retry")}
            </Button>
            {/* Using <a> instead of React Router's <Link> is intentional here:
                error boundaries may not have reliable access to router context,
                and a full page reload ensures the error boundary state is fully reset. */}
            <a href={HOME} className="kg-btn flex items-center gap-2 px-4 py-2 text-sm">
              {t("errorBoundary.goToDashboard")}
            </a>
            {this.state.error && (
              <Tooltip content={t("errorBoundary.copyErrorDetailsForTip")}>
              <Button
                onClick={() => {
                  const report = formatErrorForIssue(this.state.error);
                  void writeClipboard(report).catch(() => undefined); // the error and its stack are on screen to select
                }}
                iconLeft={<ClipboardCopy className="w-3.5 h-3.5" />}
              >
                {t("errorBoundary.copy")}
              </Button>
              </Tooltip>
            )}
          </div>
          {/* Structured error reference */}
          {this.state.error && (() => {
            const err = this.state.error as { requestId?: string; source?: string };
            if (!err.requestId && !err.source) return null;
            return (
              <p className="text-xs text-content-tertiary text-center">
                {err.requestId && <>{t("errorBoundary.ref")} <code className="font-mono">{err.requestId}</code></>}
                {err.requestId && err.source && " · "}
                {err.source && <code className="font-mono">{err.source}</code>}
              </p>
            );
          })()}
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * Per-route error boundary wrapper.
 *
 * Automatically resets the error state when the URL changes (via
 * `resetKey` defaulting to `location.pathname`), so navigating
 * away from a broken route clears the error.
 */
export function RouteErrorBoundary({ resetKey, ...props }: RouteProps) {
  const location = useLocation();
  return <RouteErrorBoundaryInner {...props} resetKey={resetKey ?? location.pathname} />;
}

/**
 * Lightweight inline error boundary for individual cards/sections.
 *
 * Shows a compact error bar with a retry button so neighboring
 * content remains unaffected. Ideal for wrapping dashboard widgets
 * or table sections that may fail independently.
 *
 * **Self-healing:** For transient errors (network, data-shape issues)
 * automatically retries up to `maxRetries` times with exponential
 * backoff before showing the error UI. This prevents brief API glitches
 * from permanently breaking a section.
 */
export class SectionErrorBoundary extends Component<SectionProps, SectionState> {
  private _retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(props: SectionProps) {
    super(props);
    this.state = { hasError: false, error: null, errorInfo: "", showDetails: false, retryCount: 0, isAutoRetrying: false };
  }

  static getDerivedStateFromError(error: unknown): Partial<SectionState> {
    const normalized =
      error instanceof Error
        ? error
        : new Error(typeof error === "string" ? error : "Non-Error value thrown");
    return { hasError: true, error: normalized };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error(`[KubeGlass] Section error${this.props.name ? ` (${this.props.name})` : ""}:`, error, info);

    const maxRetries = this.props.maxRetries ?? MAX_AUTO_RETRIES;
    if (isTransientError(error) && this.state.retryCount < maxRetries) {
      const delay = BASE_RETRY_DELAY_MS * Math.pow(2, this.state.retryCount);
      this._retryTimer = setTimeout(() => {
        this.setState((prev) => ({
          hasError: false,
          error: null,
          errorInfo: "",
          isAutoRetrying: false,
          retryCount: prev.retryCount + 1,
        }));
      }, delay);
    }
  }

  componentWillUnmount() {
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
  }

  render() {
    if (this.state.hasError) {
      const maxRetries = this.props.maxRetries ?? MAX_AUTO_RETRIES;
      const willAutoRetry = isTransientError(this.state.error) && this.state.retryCount < maxRetries;

      // If scheduled for auto-retry, show a subtle loading indicator
      if (willAutoRetry) {
        return (
          <div className="flex items-center gap-2 p-3 rounded-lg bg-surface-inset/50" role="status" aria-live="polite">
            <RotateCcw className="w-3.5 h-3.5 text-content-tertiary animate-spin" aria-hidden="true" />
            <span className="text-xs text-content-tertiary">
              {this.props.name
                ? t("errorBoundary.retryingNamed", { name: this.props.name, attempt: this.state.retryCount + 1 })
                : t("errorBoundary.retrying", { attempt: this.state.retryCount + 1 })}
            </span>
          </div>
        );
      }

      return (
        <div className="flex items-center gap-3 p-4 rounded-lg bg-status-error-muted border border-status-error/20" role="alert">
          <AlertTriangle className="w-4 h-4 text-status-error shrink-0" aria-hidden="true" />
          <div className="flex-1 min-w-0">
            <p className="text-xs font-medium text-status-error">
              {this.props.name ? t("errorBoundary.failedNamed", { name: this.props.name }) : t("errorBoundary.failed")}
            </p>
            {this.state.error && (
              <p className="text-xs text-content-tertiary truncate mt-0.5">{this.state.error.message}</p>
            )}
            {this.state.retryCount > 0 && (
              <p className="text-xs text-content-tertiary mt-0.5">
                {t("errorBoundary.autoRetryFailed", { count: this.state.retryCount })}
              </p>
            )}
          </div>
          <Tooltip content={t("errorBoundary.copyForIssueTip")}>
          <Button
            onClick={() => {
              const report = formatErrorForIssue(this.state.error);
              void writeClipboard(report).catch(() => undefined); // the error and its stack are on screen to select
            }}
            size="xs"
            aria-label={t("errorBoundary.copyErrorDetailsFor")}
            iconLeft={<ClipboardCopy className="w-3 h-3" aria-hidden="true" />}
          >
            <span className="sr-only sm:not-sr-only">{t("errorBoundary.copy")}</span>
          </Button>
          </Tooltip>
          {isChunkError(this.state.error) ? (
            <Button onClick={reloadPage} size="xs" iconLeft={<RotateCcw className="w-3 h-3" aria-hidden="true" />}>
              {t("errorBoundary.reloadPage")}
            </Button>
          ) : (
            <Tooltip content={t("errorBoundary.retryTip")}>
            <Button
              onClick={() => this.setState({ hasError: false, error: null, errorInfo: "", retryCount: 0, isAutoRetrying: false })}
              size="xs"
              aria-label={t("errorBoundary.retryLoadingThisSection")}
              iconLeft={<RotateCcw className="w-3 h-3" aria-hidden="true" />}
            >
              <span className="sr-only sm:not-sr-only">{t("errorBoundary.retry")}</span>
            </Button>
            </Tooltip>
          )}
        </div>
      );
    }
    return this.props.children;
  }
}
