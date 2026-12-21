// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Settings: one page of plain rows, each a setting, what it does and its
 * control. Everything but the Server section is this browser's; Server is
 * KubeGlass's own and applies to everyone. The filter at the top hides the
 * rows that don't match; ?tab= scrolls to a section, as the old tabs did.
 */
import { Check, Copy, ExternalLink, Loader2, RotateCcw, Volume2 } from "lucide-react";
import { createContext, isValidElement, memo, type ReactNode, useCallback, useContext, useDeferredValue, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useShallow } from "zustand/react/shallow";

import { ClusterPicker, DefaultNamespaceField, DisplayNameField, PrometheusField, useSettingsStorage } from "@/components/cluster-settings/ClusterSettingsFields";
import { ExtensionsEditor } from "@/components/extensions/ExtensionsEditor";
import { ClusterColorPicker } from "@/components/fleet/ClusterMarks";
import { Breadcrumb } from "@/components/layout/Breadcrumb";
import { kubeToast } from "@/components/notifications/Toast";
import { EmptyState } from "@/components/shared/EmptyState";
import { MetricsSourceNote } from "@/components/shared/MetricsSourceNote";
import { QueryError } from "@/components/shared/QueryError";
import { StandalonePageHeader } from "@/components/shared/StandalonePageHeader";
import { Button, Select } from "@/components/ui";
import { SearchInput } from "@/components/ui/SearchInput";
import { Switch } from "@/components/ui/Switch";
import { updateSummary } from "@/components/updates/update-text";
import { openUpdateDialog } from "@/components/updates/UpdateDialog";
import { useClusterInfo, useContexts } from "@/hooks/kube-query";
import { useWhoAmI } from "@/hooks/security/usePermissions";
import { useResetSetting, useSettings, useUpdateSettings } from "@/hooks/settings/useSettings";
import { useCheckForUpdates, useUpdateStatus } from "@/hooks/settings/useUpdates";
import { useCopyToClipboard } from "@/hooks/ui/useCopyToClipboard";
import { useExtensions } from "@/hooks/useExtensions";
import { useFilterFocus } from "@/hooks/useFilterFocus";
import { useOnChange } from "@/hooks/useOnChange";
import { useSearchParam } from "@/hooks/useSearchParam";
import { hasMessage, sentenceGap, SUPPORTED_LOCALES, t, Trans } from "@/i18n";
import { MAX_ALLOWED_NAMESPACES } from "@/lib/allowed-namespaces";
import { apiClient } from "@/lib/api";
import { APP_VERSION } from "@/lib/app-version";
import { AGENT_CLIS, agentCli } from "@/lib/ask-agent";
import { authSession, usesSignIn } from "@/lib/auth";
import { BASE_PATH, withBase } from "@/lib/base-path";
import { useClusterMarks } from "@/lib/cluster-marks";
import { GITHUB_URL } from "@/lib/constants";
import { isDemoMode } from "@/lib/demoMode";
import { install, runsAsApp, useInstallOffer } from "@/lib/install";
import { localShellRefusal } from "@/lib/localShell";
import { mcpHttpSetups, mcpHttpUrl, type McpSetup, mcpSetups, mcpUrl } from "@/lib/mcp-setup";
import { prefersReducedMotion } from "@/lib/motion";
import { playChime } from "@/lib/notify";
import { cn, type InstallWay, installWay, isMac } from "@/lib/utils";
import { TEXT_SIZES, type TextSize, type TimeFormat, useAppStore } from "@/stores/appStore";
import { useFleetStore } from "@/stores/fleetStore";
import { useTerminalStore } from "@/stores/terminalStore";
import type { DensityMode } from "@/types/fleet";
import type { SettingEntry } from "@/types/settings";
import type { BellStyle, CursorStyle } from "@/types/terminal";


const SECTIONS = ["appearance", "accessibility", "notifications", "cluster", "data", "colors", "terminal", "extensions", "ai", "server", "about"] as const;
type SectionId = (typeof SECTIONS)[number];

const SECTION_TITLE: Record<SectionId, () => string> = {
  appearance: () => t("settings.appearance"),
  accessibility: () => t("settings.accessibility"),
  notifications: () => t("settings.notifications"),
  cluster: () => t("settings.sections.cluster"),
  data: () => t("settings.sections.data"),
  colors: () => t("settings.sections.colors"),
  terminal: () => t("settings.terminal"),
  extensions: () => t("settings.sections.extensions"),
  ai: () => t("settings.sections.ai"),
  server: () => t("settings.sections.server"),
  about: () => t("settings.about"),
};

/** The old tabs, for links made before Settings was one page. */
// And the word the section's title uses where it isn't its id: Clusters.
const OLD_TABS: Record<string, SectionId> = { integrations: "server", data: "cluster", clusters: "cluster" };

/** Settings the server looks for in the cluster when they are empty. */
const DISCOVERED_SETTINGS = new Set(["prometheus_url", "alertmanager_url"]);

function formatSettingValue(value: string | number | boolean, key: string) {
  if (typeof value === "boolean") return value ? t("settings.values.on") : t("settings.values.off");
  if (typeof value === "number") return Number.isInteger(value) ? value.toString() : value.toFixed(2).replace(/\.00$/, "");
  if (value === "") return DISCOVERED_SETTINGS.has(key) ? t("settings.values.automatic") : t("settings.values.notSet");
  return value;
}

/**
 * A runtime setting's label or description in the UI language. The server
 * sends English; keys this build doesn't know keep the server's text.
 */
function settingText(entry: SettingEntry, field: "label" | "description"): string {
  const key = `settings.server.${entry.key}.${field}`;
  return hasMessage(key) ? t(key) : entry[field];
}

/** What the filter box holds, lowercased; rows that don't match render nothing. */
const FilterContext = createContext("");

/** Whether every word of the filter is in text. */
function matchesFilter(filter: string, text: string): boolean {
  const lower = text.toLowerCase();
  return !filter || filter.split(/\s+/).every((word) => lower.includes(word));
}

/** A section: its heading and its rows. With no row matching the filter, CSS hides it. */
function Section({ id, note, children }: { id: SectionId; note?: ReactNode; children: ReactNode }) {
  return (
    <section id={`settings-${id}`} aria-labelledby={`settings-${id}-title`} className="scroll-mt-4 [&:not(:has([data-setting-row]))]:hidden">
      <h2 id={`settings-${id}-title`} className="text-sm font-semibold text-content">{SECTION_TITLE[id]()}</h2>
      {note && <div className="mt-1 max-w-2xl text-xs text-content-tertiary">{note}</div>}
      <div className="mt-2 divide-y divide-border/60 rounded-lg border border-border bg-surface">{children}</div>
    </section>
  );
}

/**
 * One setting: what it is and does on the left, its control on the right.
 * `more` goes under the description, for a setting's own sub-controls.
 */
function Row({ label, labelId, description, keywords, control, more }: {
  label: string;
  /** The label's id, for a control in `more` that it names. */
  labelId?: string;
  description?: ReactNode;
  /** More words the filter matches. */
  keywords?: string;
  control?: ReactNode;
  more?: ReactNode;
}) {
  const filter = useContext(FilterContext);
  if (!matchesFilter(filter, `${label} ${typeof description === "string" ? description : ""} ${keywords ?? ""}`)) return null;
  // A switch fits beside the text on a phone; wider controls go under it.
  const beside = isValidElement(control) && (control.type === Toggle || control.type === Switch);
  return (
    <div data-setting-row className={cn("flex gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6", beside ? "flex-row items-start justify-between" : "flex-col")}>
      <div className="min-w-0">
        <p id={labelId} className="text-sm text-content">{label}</p>
        {description && <div className="mt-0.5 max-w-xl text-xs text-content-tertiary">{description}</div>}
        {more && <div className="mt-2">{more}</div>}
      </div>
      {control && <div className="shrink-0 sm:pt-0.5">{control}</div>}
    </div>
  );
}

/** A choice of a few values, as toggle buttons. */
function Choice<V extends string | number>({ label, value, options, onChange }: {
  label: string;
  value: V;
  options: readonly { value: V; label: string; title?: string }[];
  onChange: (value: V) => void;
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex flex-wrap gap-px rounded-md bg-surface-inset p-px">
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          aria-pressed={value === o.value}
          title={o.title}
          onClick={() => onChange(o.value)}
          className={cn(
            "rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors",
            value === o.value ? "bg-surface-elevated text-content shadow-sm" : "text-content-secondary hover:text-content",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

const Toggle = ({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (on: boolean) => void; disabled?: boolean }) => (
  <Switch checked={checked} onChange={onChange} aria-label={label} disabled={disabled} />
);

const AppearanceSection = memo(function AppearanceSection() {
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const locale = useAppStore((s) => s.locale);
  const setLocale = useAppStore((s) => s.setLocale);
  const timeFormat = useAppStore((s) => s.timeFormat);
  const setTimeFormat = useAppStore((s) => s.setTimeFormat);
  const textSize = useAppStore((s) => s.textSize ?? "auto");
  const setTextSize = useAppStore((s) => s.setTextSize);
  const densityMode = useFleetStore((s) => s.densityMode);
  const setDensityMode = useFleetStore((s) => s.setDensityMode);
  const detailPane = useAppStore((s) => s.detailPane);
  const setDetailPane = useAppStore((s) => s.setDetailPane);
  return (
    <Section id="appearance">
      <Row
        label={t("settings.theme")}
        description={t("settings.chooseTheKubeglassTheme")}
        keywords="dark light system mode"
        control={<Choice label={t("settings.theme")} value={theme} onChange={setTheme} options={(["light", "dark", "system"] as const).map((v) => ({ value: v, label: t(`settings.values.theme.${v}`) }))} />}
      />
      <Row
        label={t("settings.language")}
        description={t("settings.chooseTheInterfaceLanguage")}
        keywords="locale"
        control={<Select value={locale} onChange={setLocale} aria-label={t("settings.language")} className="h-7 py-0 pl-2 pr-7 text-xs" options={SUPPORTED_LOCALES.map((l) => ({ value: l.code, label: l.native ?? l.label }))} />}
      />
      <Row
        label={t("settings.timeFormat")}
        description={t("settings.choose24HourOr")}
        keywords="clock"
        control={<Choice<TimeFormat> label={t("settings.timeFormat")} value={timeFormat} onChange={setTimeFormat} options={(["24h", "12h"] as const).map((v) => ({ value: v, label: t(`settings.values.timeFormat.${v}`) }))} />}
      />
      <Row
        label={t("settings.textSize")}
        description={t("settings.textSizeHint")}
        keywords="zoom font scale bigger larger tv 4k 8k"
        control={<Choice<TextSize> label={t("settings.textSize")} value={textSize} onChange={setTextSize} options={TEXT_SIZES.map((v) => ({ value: v, label: v === "auto" ? t("settings.values.textSize.auto") : t("settings.values.textSize.percent", { value: v }) }))} />}
      />
      <Row
        label={t("settings.displayDensity")}
        description={t("settings.controlsRowHeightAnd")}
        keywords="compact comfortable spacing"
        control={<Choice<DensityMode> label={t("settings.displayDensity")} value={densityMode} onChange={setDensityMode} options={(["compact", "comfortable"] as const).map((v) => ({ value: v, label: t(`settings.values.density.${v}`) }))} />}
      />
      <Row
        label={t("settings.detailPane")}
        description={t("settings.detailPaneDescription")}
        keywords="split pane side by side drawer"
        control={<Toggle label={t("settings.detailPane")} checked={detailPane} onChange={setDetailPane} />}
      />
      <Row
        label={t("settings.ownWindow")}
        description={t(OWN_WINDOW_STEPS[installWay()])}
        keywords="install app pwa dock taskbar window home screen"
        control={<OwnWindow />}
      />
    </Section>
  );
});

const AccessibilitySection = memo(function AccessibilitySection() {
  const enhancedContrast = useAppStore((s) => s.enhancedContrast);
  const setEnhancedContrast = useAppStore((s) => s.setEnhancedContrast);
  const enhancedText = useAppStore((s) => s.enhancedText);
  const setEnhancedText = useAppStore((s) => s.setEnhancedText);
  const reducedMotionOverride = useAppStore((s) => s.reducedMotionOverride);
  const setReducedMotionOverride = useAppStore((s) => s.setReducedMotionOverride);
  return (
    <Section id="accessibility">
      <Row label={t("settings.enhancedContrast")} description={t("settings.raisesTextContrastTo")} keywords="wcag aaa" control={<Toggle label={t("settings.enhancedContrast")} checked={enhancedContrast} onChange={setEnhancedContrast} />} />
      <Row label={t("settings.enhancedTextReadability")} description={t("settings.increasesLineHeightLimits")} keywords="text spacing" control={<Toggle label={t("settings.enhancedTextReadability")} checked={enhancedText} onChange={setEnhancedText} />} />
      <Row label={t("settings.motionAnimationsOverride")} description={t("settings.kubeglassRespectsYourOs")} keywords="motion reduced" control={<Toggle label={t("settings.motionAnimationsOverride")} checked={reducedMotionOverride} onChange={setReducedMotionOverride} />} />
    </Section>
  );
});

const TOAST_POSITIONS = ["bottom-right", "top-right", "bottom-left", "top-left"] as const;
const TOAST_POSITION_LABEL: Record<(typeof TOAST_POSITIONS)[number], string> = {
  "bottom-right": "settings.bottomRight",
  "top-right": "settings.topRight",
  "bottom-left": "settings.bottomLeft",
  "top-left": "settings.topLeft",
};
const TOAST_DURATIONS = [
  { value: "short", label: "settings.short", seconds: 3 },
  { value: "normal", label: "settings.normal", seconds: 5 },
  { value: "long", label: "settings.long", seconds: 8 },
] as const;

/** Whether the browser lets KubeGlass show desktop notifications, and a way to ask it. */
function useNotificationPermission() {
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(typeof Notification === "undefined" ? "unsupported" : Notification.permission);
  const ask = useCallback(async (): Promise<NotificationPermission | "unsupported"> => {
    if (typeof Notification === "undefined") return "unsupported";
    const answer = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    setPermission(answer);
    return answer;
  }, []);
  return { permission, ask };
}

const NotificationsSection = memo(function NotificationsSection() {
  const toastsEnabled = useAppStore((s) => s.toastsEnabled);
  const setToastsEnabled = useAppStore((s) => s.setToastsEnabled);
  const toastPosition = useAppStore((s) => s.toastPosition);
  const setToastPosition = useAppStore((s) => s.setToastPosition);
  const toastDuration = useAppStore((s) => s.toastDuration);
  const setToastDuration = useAppStore((s) => s.setToastDuration);
  const soundEnabled = useAppStore((s) => s.soundEnabled);
  const setSoundEnabled = useAppStore((s) => s.setSoundEnabled);
  const notifyDesktop = useAppStore((s) => s.notifyDesktop);
  const setNotifyDesktop = useAppStore((s) => s.setNotifyDesktop);
  const notifyAllNamespaces = useAppStore((s) => s.notifyAllNamespaces);
  const setNotifyAllNamespaces = useAppStore((s) => s.setNotifyAllNamespaces);
  const quietHoursEnabled = useAppStore((s) => s.quietHoursEnabled);
  const setQuietHoursEnabled = useAppStore((s) => s.setQuietHoursEnabled);
  const quietHoursStart = useAppStore((s) => s.quietHoursStart);
  const setQuietHoursStart = useAppStore((s) => s.setQuietHoursStart);
  const quietHoursEnd = useAppStore((s) => s.quietHoursEnd);
  const setQuietHoursEnd = useAppStore((s) => s.setQuietHoursEnd);
  const { permission, ask } = useNotificationPermission();
  // Turning desktop notifications on asks the browser first.
  const toggleDesktop = useCallback(async (on: boolean) => {
    setNotifyDesktop(on && (await ask()) === "granted");
  }, [setNotifyDesktop, ask]);

  return (
    <Section id="notifications">
      <p className="px-4 pt-3 text-xs text-content-tertiary">{t("settings.notificationsIntro")}</p>
      <Row
        label={t("settings.problemToasts")}
        description={t("settings.problemToastsDescription")}
        keywords="popup toast position duration"
        control={<Toggle label={t("settings.problemToasts")} checked={toastsEnabled} onChange={setToastsEnabled} />}
        more={toastsEnabled && (
          <div className="flex flex-wrap items-center gap-2">
            <Select value={toastPosition} onChange={(v) => setToastPosition(v as typeof toastPosition)} aria-label={t("settings.position")} className="h-7 py-0 pl-2 pr-7 text-xs" options={TOAST_POSITIONS.map((p) => ({ value: p, label: t(TOAST_POSITION_LABEL[p]) }))} />
            <Select value={toastDuration} onChange={(v) => setToastDuration(v as typeof toastDuration)} aria-label={t("settings.displayDuration")} className="h-7 py-0 pl-2 pr-7 text-xs" options={TOAST_DURATIONS.map((d) => ({ value: d.value, label: `${t(d.label)} (${t("settings.seconds", { count: d.seconds })})` }))} />
          </div>
        )}
      />
      <Row
        label={t("settings.problemSound")}
        description={t("settings.problemSoundDescription")}
        keywords="chime audio"
        control={(
          <div className="flex items-center gap-2">
            {soundEnabled && <Button size="xs" variant="ghost" iconLeft={<Volume2 className="size-3.5" />} onClick={playChime}>{t("settings.testSound")}</Button>}
            <Toggle
              label={t("settings.problemSound")}
              checked={soundEnabled}
              onChange={(on) => {
                setSoundEnabled(on);
                // Browsers play sound only after a click; this one unlocks it for later.
                if (on) playChime();
              }}
            />
          </div>
        )}
      />
      <Row
        label={t("settings.problemDesktop")}
        description={permission === "denied" ? t("settings.desktopNotificationsAreBlocked") : permission === "unsupported" ? t("settings.desktopUnsupported") : t("settings.problemDesktopDescription")}
        keywords="browser system os"
        control={<Toggle label={t("settings.problemDesktop")} checked={notifyDesktop && permission === "granted"} disabled={permission === "denied" || permission === "unsupported"} onChange={(on) => void toggleDesktop(on)} />}
      />
      <Row
        label={t("settings.problemsEveryNamespace")}
        description={t("settings.problemsEveryNamespaceDescription")}
        keywords="namespace all other filter"
        control={<Toggle label={t("settings.problemsEveryNamespace")} checked={notifyAllNamespaces} onChange={setNotifyAllNamespaces} />}
      />
      <Row
        label={t("settings.quietHours")}
        description={t("settings.silenceAlertsDuringA")}
        keywords="mute silence schedule"
        control={<Toggle label={t("settings.quietHours")} checked={quietHoursEnabled} onChange={setQuietHoursEnabled} />}
        more={quietHoursEnabled && (
          <div className="flex items-center gap-2 text-xs text-content-secondary">
            <label className="flex items-center gap-1.5">
              {t("settings.from")}
              <input type="time" value={quietHoursStart} onChange={(e) => setQuietHoursStart(e.target.value)} className="kg-input h-7 px-2 py-0 text-xs" />
            </label>
            <label className="flex items-center gap-1.5">
              {t("settings.until")}
              <input type="time" value={quietHoursEnd} onChange={(e) => setQuietHoursEnd(e.target.value)} className="kg-input h-7 px-2 py-0 text-xs" />
            </label>
          </div>
        )}
      />
    </Section>
  );
});

/**
 * The extensions file (internal/extensions): where it is, what it adds,
 * and the editor that changes it.
 */
const ExtensionsSection = memo(function ExtensionsSection() {
  const { data } = useExtensions();
  const counts = data?.found
    ? t("extensionsEditor.counts", {
      actions: data.actions?.length ?? 0,
      columns: data.columns?.length ?? 0,
      aliases: Object.keys(data.aliases ?? {}).length,
      hotkeys: Object.keys(data.hotkeys ?? {}).length,
      links: data.links?.length ?? 0,
      panels: data.panels?.length ?? 0,
    })
    : t("extensionsEditor.none");
  const filter = useContext(FilterContext);
  const label = t("settings.extensionsFile");
  const keywords = "plugins actions columns aliases hotkeys keys links sidebar panels grafana k9s import yaml editor";
  return (
    <Section id="extensions" note={t("extensionsEditor.note")}>
      <Row
        label={label}
        description={counts}
        keywords={keywords}
        control={<code className="break-all font-mono text-xs text-content-secondary">{data?.path || "–"}</code>}
      />
      {/* The editor takes the section's whole width, under the row. */}
      {matchesFilter(filter, `${label} ${counts} ${keywords}`) && (
        <div data-setting-row className="px-4 pb-4 pt-1">
          <ExtensionsEditor />
        </div>
      )}
    </Section>
  );
});

/** Namespaces to use on this cluster, for accounts that can't list them all. */
function AllowedNamespaces({ context }: { context: string }) {
  const saved = useAppStore((s) => s.allowedNamespacesByContext[context]);
  const setAllowedNamespaces = useAppStore((s) => s.setAllowedNamespaces);
  const savedText = (saved ?? []).join("\n");
  const [draft, setDraft] = useState(savedText);
  useOnChange(savedText, setDraft);
  const parsed = draft.split(/[\s,]+/).filter(Boolean);
  const dirty = parsed.join("\n") !== savedText;
  // The server reads at most this many in a request, and keeps no more.
  const count = new Set(parsed).size;
  const tooMany = dirty && count > MAX_ALLOWED_NAMESPACES;
  const labelId = useId();
  const hintId = useId();
  return (
    <Row
      label={t("settings.allowedNamespaces2")}
      labelId={labelId}
      description={t("settings.allowedNamespaces.descriptionNamed", { context })}
      keywords="namespace permission forbidden rbac"
      more={(
        <div className="space-y-2">
          {/* Named by the setting, so "Allowed namespaces" reaches it; the hint describes it. */}
          <p id={hintId} className="sr-only">{t("settings.oneNamespacePerLine")}</p>
          <textarea
            aria-labelledby={labelId}
            aria-describedby={hintId}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={3}
            spellCheck={false}
            placeholder={t("settings.oneNamespacePerLine")}
            className="kg-input block w-full max-w-sm px-2.5 py-2 font-mono text-xs"
          />
          <div className="flex gap-2">
            <Button size="xs" onClick={() => setAllowedNamespaces(context, parsed)} disabled={!dirty || tooMany}>{t("settings.save")}</Button>
            {(saved?.length ?? 0) > 0 && <Button size="xs" variant="ghost" onClick={() => setAllowedNamespaces(context, [])}>{t("settings.clear")}</Button>}
          </div>
          {tooMany ? (
            <p role="alert" className="text-xs text-status-error">{t("settings.allowedNamespaces.tooMany", { count, max: MAX_ALLOWED_NAMESPACES })}</p>
          ) : (saved?.length ?? 0) > MAX_ALLOWED_NAMESPACES && (
            <p className="text-xs text-status-warning">{t("settings.allowedNamespaces.firstUsed", { max: MAX_ALLOWED_NAMESPACES })}</p>
          )}
        </div>
      )}
    />
  );
}

/**
 * One cluster's settings: the current cluster's, or the one picked (or
 * named by ?cluster=, as the Clusters page links). The Prometheus URL is
 * KubeGlass's and applies to everyone; the rest are the user's.
 */
const ClusterSection = memo(function ClusterSection() {
  const current = useAppStore((s) => s.currentContext);
  const [picked, setPicked] = useSearchParam("cluster");
  const context = picked || current;
  const setClusterMark = useAppStore((s) => s.setClusterMark);
  const marks = useClusterMarks(context);
  const { data: contexts } = useContexts();
  const storage = useSettingsStorage();
  const fromKubeconfig = contexts?.find((c) => c.name === context)?.displayName;
  if (!context) return null;
  const kept = storage.onServer ? t("clusterSettings.keptOnServer", { user: storage.user ?? "" }) : t("clusterSettings.keptInBrowser");
  return (
    <Section id="cluster" note={<Trans k="clusterSettings.note" values={{ kept, clusters: <Link to="/clusters" className="text-content-link hover:underline">{t("settings.clustersPage")}</Link> }} />}>
      {(contexts?.length ?? 0) > 1 && (
        <Row
          label={t("clusterSettings.cluster")}
          description={t("clusterSettings.clusterHint")}
          keywords="cluster context kubeconfig pick"
          control={<ClusterPicker value={context} onChange={(c) => setPicked(c === current ? "" : c)} />}
        />
      )}
      <Row
        label={t("clusterSettings.displayName")}
        description={fromKubeconfig ? t("clusterSettings.displayNameFromHeadlamp", { name: fromKubeconfig, context }) : t("clusterSettings.displayNameHint", { context })}
        keywords="name rename alias label headlamp"
        control={<DisplayNameField key={context} context={context} />}
      />
      <Row
        label={t("clusterSettings.defaultNamespace")}
        description={t("clusterSettings.defaultNamespaceHint")}
        keywords="namespace default open start"
        control={<DefaultNamespaceField key={context} context={context} />}
      />
      <Row
        label={marks.guessed && marks.production ? `${t("clusterMarks.production")} ${t("clusterMarks.guessed")}` : t("clusterMarks.production")}
        description={t("clusterMarks.productionHint")}
        keywords="prod protect confirm"
        control={<Toggle label={t("clusterMarks.production")} checked={marks.production} onChange={(on) => setClusterMark(context, { production: on })} />}
      />
      <Row
        label={t("clusterMarks.readOnly")}
        description={t("clusterMarks.readOnlyHint")}
        keywords="lock safe"
        control={<Toggle label={t("clusterMarks.readOnly")} checked={marks.readOnly} onChange={(on) => setClusterMark(context, { readOnly: on || undefined })} />}
      />
      <Row
        label={t("clusterMarks.color")}
        description={t("clusterMarks.colorHint")}
        keywords="colour color tint pill stripe"
        control={<ClusterColorPicker name={context} />}
      />
      <AllowedNamespaces context={context} />
      <Row
        label={t("clusterSettings.prometheus")}
        description={t("clusterSettings.prometheusHint")}
        keywords="prometheus metrics promql usage url server"
        control={<PrometheusField key={context} context={context} />}
        // What KubeGlass reads usage from now, for the cluster it is on.
        more={context === current ? <MetricsSourceNote /> : undefined}
      />
    </Section>
  );
});

const POLL_SPEEDS = [
  { value: 0.5, label: "settings.fast", title: "settings.2PollingRateMore" },
  { value: 1, label: "settings.normal", title: "settings.defaultBalancedPolling" },
  { value: 2, label: "settings.relaxed", title: "settings.pollingRateLighterOn" },
  { value: 4, label: "settings.slow", title: "settings.pollingRateMinimalApi" },
] as const;

const DataSection = memo(function DataSection() {
  const poll = useAppStore((s) => s.pollSpeedMultiplier);
  const setPoll = useAppStore((s) => s.setPollSpeedMultiplier);
  return (
    <Section id="data">
      <Row
        label={t("settings.dataFreshness")}
        description={t("settings.resourceTablesPollAutomatically")}
        keywords="poll refresh speed watch"
        control={<Choice<number> label={t("settings.pollingSpeed")} value={poll} onChange={setPoll} options={POLL_SPEEDS.map((p) => ({ value: p.value, label: t(p.label), title: t(p.title) }))} />}
      />
      <Row
        label={t("settings.recentResources")}
        description={t("settings.trackYourLast20")}
        keywords="history visited"
        control={<Button size="xs" onClick={() => useAppStore.getState().clearRecentResources()}>{t("settings.clearRecentResources")}</Button>}
      />
    </Section>
  );
});

const ColorsSection = memo(function ColorsSection() {
  const s = useAppStore(useShallow((st) => ({
    cmdkHighlightMatches: st.cmdkHighlightMatches, setCmdkHighlightMatches: st.setCmdkHighlightMatches,
    cmdkKindBadges: st.cmdkKindBadges, setCmdkKindBadges: st.setCmdkKindBadges,
    diffEnhancedIndicators: st.diffEnhancedIndicators, setDiffEnhancedIndicators: st.setDiffEnhancedIndicators,
    logDebugStyling: st.logDebugStyling, setLogDebugStyling: st.setLogDebugStyling,
    logEnhancedColors: st.logEnhancedColors, setLogEnhancedColors: st.setLogEnhancedColors,
    terminalShellColorize: st.terminalShellColorize, setTerminalShellColorize: st.setTerminalShellColorize,
    eventEnhancedColors: st.eventEnhancedColors, setEventEnhancedColors: st.setEventEnhancedColors,
  })));
  const rows: { label: string; description: string; checked: boolean; set: (on: boolean) => void; keywords: string }[] = [
    { label: t("settings.searchMatchHighlighting"), description: t("settings.highlightMatchedCharactersIn"), checked: s.cmdkHighlightMatches, set: s.setCmdkHighlightMatches, keywords: "palette" },
    { label: t("settings.resourceKindBadges"), description: t("settings.showColoredKindMarkers"), checked: s.cmdkKindBadges, set: s.setCmdkKindBadges, keywords: "palette" },
    { label: t("settings.enhancedDiffIndicators"), description: t("settings.makeInsertionsAndDeletions"), checked: s.diffEnhancedIndicators, set: s.setDiffEnhancedIndicators, keywords: "yaml" },
    { label: t("settings.debugLogStyling"), description: t("settings.addABorderAnd"), checked: s.logDebugStyling, set: s.setLogDebugStyling, keywords: "logs" },
    { label: t("settings.enhancedLogColors"), description: t("settings.useRicherColorsIn"), checked: s.logEnhancedColors, set: s.setLogEnhancedColors, keywords: "logs" },
    { label: t("settings.terminalShellColorization"), description: t("settings.autoColorKubectlAnd"), checked: s.terminalShellColorize, set: s.setTerminalShellColorize, keywords: "terminal kubectl helm" },
    { label: t("settings.enhancedEventColors"), description: t("settings.colorCodeEventRows"), checked: s.eventEnhancedColors, set: s.setEventEnhancedColors, keywords: "events" },
  ];
  return (
    <Section id="colors" note={t("settings.colorEnhancementsAreEnabled")}>
      {rows.map((r) => (
        <Row key={r.label} label={r.label} description={r.description} keywords={`colors ${r.keywords}`} control={<Toggle label={r.label} checked={r.checked} onChange={r.set} />} />
      ))}
    </Section>
  );
});

const SHELL_DIRS = [
  { value: "", label: "settings.default", title: "settings.serverWorkingDirectory" },
  { value: "/", label: "settings.root", title: "settings.fullFilesystemAccess" },
  { value: "$HOME", label: "settings.home", title: "settings.userHomeDirectory" },
] as const;
const CUSTOM = "custom";

const TerminalSection = memo(function TerminalSection() {
  const dir = useAppStore((s) => s.localShellStartDir);
  const setDir = useAppStore((s) => s.setLocalShellStartDir);
  const preset = SHELL_DIRS.some((p) => p.value === dir);
  const { data: clusterInfo } = useClusterInfo();
  const localShell = clusterInfo?.localShellEnabled === true;
  const refused = localShellRefusal(clusterInfo?.localShellOff);
  return (
    <Section id="terminal">
      <Row
        label={t("settings.localShell")}
        description={localShell ? t("settings.localShellOn") : (refused ?? t("settings.localShellOff"))}
        keywords="local shell kubectl computer --local-shell"
        control={<span className={cn("text-xs", localShell ? "text-status-warning" : "text-content-secondary")}>{localShell ? t("settings.values.on") : t("settings.values.off")}</span>}
      />
      <Row
        label={t("settings.localShellStartDirectory")}
        description={t("settings.chooseTheStartingDirectory") + sentenceGap() + t("settings.appliesToNewLocal")}
        keywords="shell directory path"
        control={(
          <Choice<string>
            label={t("settings.localShellStartDirectory")}
            value={preset ? dir : CUSTOM}
            onChange={(v) => setDir(v === CUSTOM ? (preset ? "/tmp" : dir) : v)}
            options={[...SHELL_DIRS.map((p) => ({ value: p.value, label: t(p.label), title: t(p.title) })), { value: CUSTOM, label: t("settings.custom") }]}
          />
        )}
        more={!preset && (
          <div>
            <input
              type="text"
              value={dir}
              onChange={(e) => setDir(e.target.value)}
              placeholder={t("settings.pathToDirectory")}
              aria-label={t("settings.localShellStartDirectory")}
              className="kg-input h-7 w-full max-w-xs px-2 py-0 font-mono text-xs"
            />
            <p className="mt-1 text-xs text-content-tertiary">{t("settings.mustBeAnAbsolute")}</p>
          </div>
        )}
      />
      <TerminalPreferences />
    </Section>
  );
});

const LINE_HEIGHTS = [1, 1.15, 1.3, 1.5];
// 3000 is the default (stores/terminalStore.ts).
const SCROLLBACK = [1000, 3000, 5000, 10000, 50000, 100000];

/** How terminals look and behave: font, cursor, scrollback, bell, selection, notifications. */
function TerminalPreferences() {
  const s = useTerminalStore(useShallow((st) => ({
    fontSize: st.globalFontSize, setFontSize: st.setGlobalFontSize,
    lineHeight: st.lineHeight, setLineHeight: st.setLineHeight,
    cursorStyle: st.cursorStyle, setCursorStyle: st.setCursorStyle,
    cursorBlink: st.cursorBlink, setCursorBlink: st.setCursorBlink,
    scrollback: st.scrollbackLines, setScrollback: st.setScrollbackLines,
    bell: st.bellStyle, setBell: st.setBellStyle,
    copyOnSelect: st.copyOnSelect, setCopyOnSelect: st.setCopyOnSelect,
    optionIsMeta: st.optionIsMeta, setOptionIsMeta: st.setOptionIsMeta,
    colorStatuses: st.colorStatuses !== false, setColorStatuses: st.setColorStatuses,
    notify: st.notifyOnCompletion, setNotify: st.setNotifyOnCompletion,
    threshold: st.notifyThresholdSeconds, setThreshold: st.setNotifyThresholdSeconds,
    wordSeparators: st.wordSeparators, setWordSeparators: st.setWordSeparators,
  })));
  const fontId = useId();
  const thresholdId = useId();
  const thresholdHintId = useId();
  // The threshold as typed: text, not a number field, which Firefox reads as
  // empty with a letter in it, so nothing was saved and nothing said why.
  const [thresholdText, setThresholdText] = useState(() => String(s.threshold));
  // An input method's full-width digits ("３０") read as digits.
  const typedThreshold = thresholdText.normalize("NFKC").trim();
  const thresholdOk = /^\d+$/.test(typedThreshold) && Number(typedThreshold) >= 1 && Number(typedThreshold) <= 600;
  const badThreshold = typedThreshold !== "" && !thresholdOk;
  const { permission, ask } = useNotificationPermission();
  const { setNotify } = s;
  // Turning it on asks the browser first: without its leave no notification shows.
  const toggleNotify = useCallback(async (on: boolean) => {
    setNotify(on && (await ask()) === "granted");
  }, [setNotify, ask]);
  return (
    <>
      <Row
        label={t("terminalSettings.fontSize")}
        keywords="terminal font text size"
        control={(
          <div className="flex items-center gap-2">
            <input
              id={fontId}
              type="range"
              min={9}
              max={24}
              value={s.fontSize}
              onChange={(e) => s.setFontSize(Number(e.target.value))}
              aria-label={t("terminalSettings.fontSize")}
              className="h-1 w-36 accent-[var(--accent)]"
            />
            <output htmlFor={fontId} className="w-10 text-right font-mono text-xs text-content">{t("settings.terminalPx", { size: s.fontSize })}</output>
          </div>
        )}
      />
      <Row
        label={t("terminalSettings.lineHeight")}
        keywords="terminal spacing"
        control={<Choice<number> label={t("terminalSettings.lineHeight")} value={s.lineHeight} onChange={s.setLineHeight} options={LINE_HEIGHTS.map((v) => ({ value: v, label: String(v) }))} />}
      />
      <Row
        label={t("settings.terminalCursor")}
        keywords="terminal cursor block bar underline"
        control={(
          <Choice<CursorStyle>
            label={t("settings.terminalCursor")}
            value={s.cursorStyle}
            onChange={s.setCursorStyle}
            options={[
              { value: "block", label: t("terminalSettings.block") },
              { value: "bar", label: t("terminalSettings.bar") },
              { value: "underline", label: t("terminalSettings.underline") },
            ]}
          />
        )}
      />
      <Row label={t("terminalSettings.cursorBlink")} keywords="terminal cursor" control={<Toggle label={t("terminalSettings.cursorBlink")} checked={s.cursorBlink} onChange={s.setCursorBlink} />} />
      <Row
        label={t("terminalSettings.scrollbackLines")}
        description={t("terminalSettings.higherValuesUseMore")}
        keywords="terminal buffer history lines"
        control={<Choice<number> label={t("terminalSettings.scrollbackLines")} value={s.scrollback} onChange={s.setScrollback} options={SCROLLBACK.map((n) => ({ value: n, label: `${n / 1000}K` }))} />}
      />
      <Row
        label={t("terminalSettings.bell")}
        keywords="terminal bell sound beep"
        control={(
          <Choice<BellStyle>
            label={t("terminalSettings.bell")}
            value={s.bell}
            onChange={s.setBell}
            options={[
              { value: "none", label: t("common.none") },
              { value: "visual", label: t("terminalSettings.visual") },
              { value: "sound", label: t("terminalSettings.sound") },
            ]}
          />
        )}
      />
      <Row
        label={t("terminalSettings.colorStatuses")}
        description={t("terminalSettings.colorStatusesHint")}
        keywords="terminal colour color highlight status running crashloopbackoff kubectl"
        control={<Toggle label={t("terminalSettings.colorStatuses")} checked={s.colorStatuses} onChange={s.setColorStatuses} />}
      />
      <Row
        label={t("terminalSettings.copyOnSelect")}
        description={t("terminalSettings.automaticallyCopySelectedText")}
        keywords="terminal clipboard selection"
        control={<Toggle label={t("terminalSettings.copyOnSelect")} checked={s.copyOnSelect} onChange={s.setCopyOnSelect} />}
      />
      {/* Off a Mac, Alt is the Meta key already. */}
      {isMac && (
        <Row
          label={t("terminalSettings.optionAsMeta")}
          description={t("terminalSettings.optionAsMetaHint")}
          keywords="terminal option alt meta key mac readline word keyboard"
          control={<Toggle label={t("terminalSettings.optionAsMeta")} checked={s.optionIsMeta} onChange={s.setOptionIsMeta} />}
        />
      )}
      <Row
        label={t("terminalSettings.notifyWhenCommandsFinish")}
        description={permission === "denied" ? t("settings.desktopNotificationsAreBlocked") : permission === "unsupported" ? t("settings.desktopUnsupported") : t("terminalSettings.sendsADesktopNotification")}
        keywords="terminal notification desktop long command"
        control={<Toggle label={t("terminalSettings.notifyWhenCommandsFinish")} checked={s.notify && permission === "granted"} disabled={permission === "denied" || permission === "unsupported"} onChange={(on) => void toggleNotify(on)} />}
        more={s.notify && permission === "granted" && (
          <>
            <div className="flex items-center gap-2 text-xs text-content-secondary">
              <label htmlFor={thresholdId}>{t("terminalSettings.notificationThreshold")}</label>
              <input
                id={thresholdId}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                value={thresholdText}
                onChange={(e) => {
                  setThresholdText(e.target.value);
                  const typed = e.target.value.normalize("NFKC").trim();
                  const n = Number(typed);
                  if (/^\d+$/.test(typed) && n >= 1 && n <= 600) s.setThreshold(n);
                }}
                aria-invalid={badThreshold || undefined}
                aria-describedby={badThreshold ? thresholdHintId : undefined}
                className="kg-input h-7 w-20 px-2 py-0 font-mono text-xs"
              />
              <span>{t("settings.terminalSeconds")}</span>
            </div>
            {/* Always there, so a screen reader reads the message as it comes. */}
            <p id={thresholdHintId} role="status" className="text-xs text-status-error [&:not(:empty)]:mt-1">{badThreshold ? t("terminalSettings.thresholdInvalid", { value: typedThreshold }) : null}</p>
          </>
        )}
      />
      <Row
        label={t("terminalSettings.wordSeparators")}
        description={t("terminalSettings.charactersThatBreakWord")}
        keywords="terminal double click select word"
        more={(
          <input
            type="text"
            value={s.wordSeparators}
            onChange={(e) => s.setWordSeparators(e.target.value)}
            aria-label={t("terminalSettings.wordSeparators")}
            className="kg-input h-7 w-full max-w-xs px-2 py-0 font-mono text-xs"
          />
        )}
      />
    </>
  );
}

const SERVER_KEYS = ["prometheus_url", "alertmanager_url", "alert_webhook_enabled", "alert_webhook_url", "alert_slack_enabled", "alert_slack_webhook_url", "log_level", "update_check"] as const;
const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal", "panic"];

/** A runtime setting from the server, with where its value comes from. */
function ServerRow({ entry, onUpdate, onReset, busy }: {
  entry: SettingEntry;
  onUpdate: (key: string, value: string | number | boolean) => void;
  onReset: (key: string) => void;
  busy: boolean;
}) {
  const label = settingText(entry, "label");
  // Text and numbers save when the field loses focus or on Enter, not on every key.
  const [local, setLocal] = useState<string | number>(entry.type === "bool" ? "" : (entry.value as string | number));
  useOnChange(entry.value, (value) => { if (entry.type !== "bool") setLocal(value as string | number); });
  const commit = () => { if (local !== entry.value) onUpdate(entry.key, local); };
  const disabled = !entry.editable || busy;
  const facts = [
    t("settings.default2", { default: formatSettingValue(entry.default, entry.key) }),
    !entry.editable && t("settings.gitopsManaged2"),
    entry.requires_restart && t("settings.restartRequired"),
  ].filter(Boolean).join(" · ");

  let control: ReactNode;
  if (entry.type === "bool") {
    control = <Switch checked={entry.value as boolean} onChange={(on) => onUpdate(entry.key, on)} aria-label={label} disabled={disabled} />;
  } else if (entry.key === "log_level") {
    control = <Select value={entry.value as string} disabled={disabled} onChange={(v) => onUpdate(entry.key, v)} aria-label={label} className="h-7 py-0 pl-2 pr-7 text-xs" options={LOG_LEVELS.map((l) => ({ value: l, label: l }))} />;
  } else {
    control = (
      <input
        type={entry.type === "number" ? "number" : "text"}
        value={local}
        disabled={disabled}
        onChange={(e) => setLocal(entry.type === "number" ? Number(e.target.value) : e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") commit(); }}
        aria-label={label}
        className="kg-input h-7 w-full px-2 py-0 font-mono text-xs disabled:opacity-60 sm:w-72"
      />
    );
  }
  return (
    <Row
      label={label}
      description={(
        <>
          {settingText(entry, "description")}
          <span className="mt-0.5 block text-xs">
            {facts}
            {entry.source === "override" && entry.editable && (
              <button type="button" disabled={busy} onClick={() => onReset(entry.key)} className="ml-2 inline-flex items-center gap-1 text-content-link hover:underline disabled:opacity-60">
                <RotateCcw className="size-3" aria-hidden />
                {t("settings.resetToDefault")}
              </button>
            )}
          </span>
        </>
      )}
      keywords={`${settingText(entry, "description")} ${entry.key.replaceAll("_", " ")} server ${entry.category}`}
      control={control}
      // What KubeGlass reads usage from now, whether this is set or found.
      more={entry.key === "prometheus_url" ? <MetricsSourceNote /> : undefined}
    />
  );
}

const ServerSection = memo(function ServerSection() {
  const filter = useContext(FilterContext);
  const { data, isLoading, isError, error, refetch } = useSettings();
  const update = useUpdateSettings();
  const reset = useResetSetting();
  const [testing, setTesting] = useState<"webhook" | "slack" | null>(null);
  const test = useCallback(async (channel: "webhook" | "slack") => {
    setTesting(channel);
    try {
      await apiClient.post("/api/v1/settings/test-webhook", { channel });
      kubeToast.success(t(`settings.testSent.${channel}`));
    } catch {
      kubeToast.error(t(`settings.testFailed.${channel}`));
    } finally {
      setTesting(null);
    }
  }, []);

  // Until the settings are in, there's nothing to filter.
  if ((isError || isLoading || !data) && filter) return null;
  if (isError) {
    return (
      <Section id="server">
        <div data-setting-row className="p-3"><QueryError error={error} onRetry={() => void refetch()} headings={{ failed: t("settings.errorLoadIntegrations") }} compact /></div>
      </Section>
    );
  }
  if (isLoading || !data) {
    return (
      <Section id="server">
        <div data-setting-row className="flex items-center gap-2 px-4 py-3 text-xs text-content-tertiary" role="status">
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
          {t("settings.loading", { title: SECTION_TITLE.server() })}
        </div>
      </Section>
    );
  }
  const byKey = new Map(data.settings.map((e) => [e.key, e]));
  const entries = SERVER_KEYS.map((k) => byKey.get(k)).filter((e) => e !== undefined);
  const busy = update.isPending || reset.isPending;
  const canEdit = entries.some((e) => e.editable);
  const note = [
    t("settings.serverNote"),
    data.is_local ? t("settings.changesSaveLocallyAnd") : t("settings.lockedValuesRemainGitops"),
    !canEdit && t("settings.serverReadOnly"),
  ].filter(Boolean).join(" ");
  return (
    <Section id="server" note={note}>
      {entries.map((e) => (
        <ServerRow key={e.key} entry={e} busy={busy} onUpdate={(key, value) => update.mutate({ [key]: value })} onReset={(key) => reset.mutate(key)} />
      ))}
      {canEdit && (
        <Row
          label={t("settings.sendTestAlert")}
          description={t("settings.sendTestAlertHint")}
          keywords="webhook slack alert test"
          control={(
            <div className="flex gap-2">
              {(["webhook", "slack"] as const).map((c) => (
                <Button key={c} size="xs" disabled={testing !== null} onClick={() => void test(c)}>
                  {testing === c ? t("settings.sending") : t(c === "webhook" ? "settings.testWebhook" : "settings.testSlack")}
                </Button>
              ))}
            </div>
          )}
        />
      )}
    </Section>
  );
});

/** One AI client's setup of kubeglass mcp, to copy. */
function AiClientRow({ setup }: { setup: McpSetup }) {
  const { copied, copy } = useCopyToClipboard();
  const onCopy = async () => {
    if (!(await copy(setup.text))) kubeToast.error(t("settings.aiClients.copyFailed"));
  };
  return (
    <Row
      label={setup.client}
      description={setup.form === "json" ? t("settings.aiClients.json", { file: setup.file }) : t("settings.aiClients.command")}
      keywords={t("settings.aiClients.keywords")}
      more={<pre className="max-w-xl whitespace-pre-wrap break-all rounded-md bg-surface-inset px-2 py-1.5 font-mono text-xs text-content-secondary">{setup.text}</pre>}
      control={(
        <Button
          size="xs"
          onClick={() => void onCopy()}
          aria-label={t("settings.aiClients.copyLabel", { client: setup.client })}
          iconLeft={copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
        >
          {copied ? t("common.copied") : t("common.copy")}
        </Button>
      )}
    />
  );
}

/**
 * The agent CLI that Ask your agent starts, on an object's page and in a
 * row's menu, in a terminal tab on this computer.
 */
function AskAgentRow() {
  const agent = useAppStore((s) => agentCli(s.askAgent));
  const setAgent = useAppStore((s) => s.setAskAgent);
  return (
    <Row
      label={t("settings.aiClients.agent")}
      description={t("settings.aiClients.agentDescription")}
      keywords={t("settings.aiClients.keywords")}
      control={<Select value={agent} onChange={(v) => setAgent(agentCli(v))} aria-label={t("settings.aiClients.agent")} className="h-7 py-0 pl-2 pr-7 text-xs" options={AGENT_CLIS.map((a) => ({ value: a.id, label: a.label }))} />}
    />
  );
}

/**
 * Setting up kubeglass mcp in AI clients: each client's command or JSON,
 * with --url when kubeglass mcp wouldn't find this KubeGlass by itself, and
 * a note when the MCP server needs a token, which no snippet holds. The
 * demo has no KubeGlass behind it, so it shows the setup for one on this
 * computer. When this KubeGlass serves MCP over HTTP (cluster/info's
 * mcpHttp), Connection offers the setups for its /mcp too; kubeglass mcp
 * stays the first choice, as it finds KubeGlass on whatever port it took.
 */
const AiClientsSection = memo(function AiClientsSection() {
  const { data: clusterInfo } = useClusterInfo();
  const demo = useAppStore((s) => s.demoActive);
  const [via, setVia] = useState<"command" | "http">("command");
  const httpUrl = !demo && clusterInfo?.mcpHttp === true ? mcpHttpUrl(window.location, BASE_PATH) : undefined;
  const overHttp = via === "http" && httpUrl !== undefined;
  const url = demo ? undefined : mcpUrl(window.location, BASE_PATH, clusterInfo?.isInCluster === true);
  const note = overHttp
    ? t("settings.aiClients.httpNote", { url: httpUrl })
    : [
      t("settings.aiClients.note"),
      url && t("settings.aiClients.remote", { url }),
      usesSignIn(authSession()?.mode) && t("settings.aiClients.token"),
    ].filter(Boolean).join(" ");
  return (
    <Section id="ai" note={note}>
      <AskAgentRow />
      {httpUrl !== undefined && (
        <Row
          label={t("settings.aiClients.connection")}
          description={t("settings.aiClients.connectionDescription", { url: httpUrl })}
          keywords={t("settings.aiClients.keywords")}
          control={(
            <Select
              value={overHttp ? "http" : "command"}
              onChange={(v) => setVia(v === "http" ? "http" : "command")}
              aria-label={t("settings.aiClients.connection")}
              className="h-7 py-0 pl-2 pr-7 text-xs"
              options={[{ value: "command", label: t("settings.aiClients.viaCommand") }, { value: "http", label: t("settings.aiClients.viaHttp") }]}
            />
          )}
        />
      )}
      {(overHttp ? mcpHttpSetups(httpUrl) : mcpSetups(url)).map((s) => <AiClientRow key={s.id} setup={s} />)}
    </Section>
  );
});

/** How to open KubeGlass in its own window, in the browser in use. */
const OWN_WINDOW_STEPS: Record<InstallWay, string> = {
  browser: "settings.ownWindowDescription",
  dock: "settings.ownWindowDock",
  homeScreen: "settings.ownWindowHomeScreen",
  android: "settings.ownWindowAndroid",
  firefox: "settings.ownWindowFirefox",
};

/** Opening KubeGlass in its own window: the browser's install offer, or how to do it by hand. */
function OwnWindow() {
  const offered = useInstallOffer();
  if (runsAsApp()) return <span className="text-xs text-content-secondary">{t("settings.ownWindowInstalled")}</span>;
  if (offered) return <Button size="xs" onClick={() => void install()}>{t("settings.ownWindowInstall")}</Button>;
  return null;
}

/** For admins: whether a newer KubeGlass is out, with how to update and Check now. */
function UpdatesRow() {
  const admin = useWhoAmI().data?.isAdmin === true;
  const { data: status, isError } = useUpdateStatus();
  const check = useCheckForUpdates();
  if (!admin || isDemoMode()) return null;
  const canCheck = !!status?.enabled && status.release;
  let summary: ReactNode = isError ? t("updates.about.loadFailed") : t("updates.about.loading");
  // errorDetail is the server's own words, in English, for whoever wants them.
  if (status) summary = <span title={status.error ? status.errorDetail : undefined}>{updateSummary(status)}</span>;
  return (
    <Row
      label={t("updates.about.label")}
      description={summary}
      keywords={t("updates.about.keywords")}
      control={(
        <div className="flex gap-2">
          {status?.available && <Button size="xs" variant="primary" onClick={openUpdateDialog}>{t("updates.howTo")}</Button>}
          {canCheck && (
            <Button
              size="xs"
              disabled={check.isPending}
              onClick={() => check.mutate(undefined, { onError: () => kubeToast.error(t("updates.about.checkFailed")) })}
              iconLeft={check.isPending ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : undefined}
            >
              {check.isPending ? t("updates.about.checking") : t("updates.about.checkNow")}
            </Button>
          )}
        </div>
      )}
    />
  );
}

const AboutSection = memo(function AboutSection() {
  const setShortcutsModalOpen = useAppStore((s) => s.setShortcutsModalOpen);
  return (
    <Section id="about">
      <Row label={t("settings.version")} keywords="kubeglass" control={<code className="rounded bg-surface-inset px-2 py-0.5 font-mono text-xs text-content-secondary">{APP_VERSION}</code>} />
      <UpdatesRow />
      <Row
        label={t("settings.sourceCode")}
        keywords="github issues releases"
        control={(
          <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-xs text-content-link hover:underline">
            {t("settings.viewOnGithub")}
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        )}
      />
      <Row
        label={t("settings.licenses")}
        description={t("settings.licensesHint")}
        keywords="open source third party notice attribution"
        control={(
          <a href={withBase("/third-party-licenses.txt")} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-xs text-content-link hover:underline">
            {t("settings.viewLicenses")}
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        )}
      />
      <Row label={t("common.keyboardShortcuts")} description={t("settings.shortcutsHint")} keywords="keys hotkeys" control={<Button size="xs" onClick={() => setShortcutsModalOpen(true)}>{t("settings.showShortcuts")}</Button>} />
      <Row
        label={t("settings.restartTour")}
        description={t("settings.tourHint")}
        keywords="onboarding"
        control={(
          <Button
            size="xs"
            onClick={() => {
              window.dispatchEvent(new CustomEvent("kubeglass:restart-tour"));
              kubeToast.success(t("settings.tourRestartedNavigateTo"));
            }}
          >
            {t("settings.startTour")}
          </Button>
        )}
      />
    </Section>
  );
});

function SettingsPage() {
  const [params] = useSearchParams();
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query.trim().toLowerCase());
  const searchRef = useRef<HTMLInputElement>(null);
  useFilterFocus(searchRef);
  const bodyRef = useRef<HTMLDivElement>(null);

  // ?tab= (and the old tab names) scrolls to that section, as a pick in the
  // section list does. Sections above it grow as their data loads (the
  // extensions editor once it comes near), so it stays at the top until they
  // settle (5 s) or the person scrolls, clicks or types.
  const tab = params.get("tab") ?? "";
  const target = (SECTIONS as readonly string[]).includes(tab)
    ? (tab as SectionId)
    : OLD_TABS[tab] ?? SECTIONS.find((id) => SECTION_TITLE[id]().toLowerCase() === tab.toLowerCase());
  const following = useRef<() => void>(undefined);
  const follow = useCallback((id: SectionId, behavior: ScrollBehavior) => {
    following.current?.();
    const toTarget = () => document.getElementById(`settings-${id}`)?.scrollIntoView?.({ block: "start", behavior });
    toTarget();
    const body = bodyRef.current;
    if (!body || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(toTarget);
    ro.observe(body);
    const inputs = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    const stop = () => {
      ro.disconnect();
      clearTimeout(timer);
      for (const e of inputs) window.removeEventListener(e, stop, true);
    };
    const timer = setTimeout(stop, 5_000);
    for (const e of inputs) window.addEventListener(e, stop, { capture: true, passive: true });
    following.current = stop;
  }, []);
  useEffect(() => {
    if (target) follow(target, "auto");
    return () => following.current?.();
  }, [target, follow]);

  // Whether any row matches the filter, from what rendered.
  const [nothing, setNothing] = useState(false);
  useLayoutEffect(() => {
    setNothing(!!deferred && !bodyRef.current?.querySelector("[data-setting-row]"));
  }, [deferred]);

  const jump = (id: SectionId) => follow(id, prefersReducedMotion() ? "auto" : "smooth");

  return (
    <div className="pb-12">
      <div className="mb-4 px-1">
        <Breadcrumb items={[{ label: t("common.settings"), path: "/settings" }]} />
      </div>
      <StandalonePageHeader title={t("common.settings")} subtitle={t("settings.managePreferencesAccessibilityAnd")} className="mb-4" />

      <div className="grid gap-6 lg:grid-cols-[11rem_minmax(0,1fr)]">
        <nav aria-label={t("settings.sectionsLabel")} className="hidden lg:block">
          <ul className="sticky top-0 space-y-0.5">
            {SECTIONS.map((id) => (
              <li key={id}>
                <button type="button" onClick={() => jump(id)} className="w-full rounded-md px-2 py-1 text-left text-sm text-content-secondary hover:bg-surface-inset hover:text-content">
                  {SECTION_TITLE[id]()}
                </button>
              </li>
            ))}
          </ul>
        </nav>

        <div className="min-w-0 max-w-4xl space-y-6">
          <SearchInput ref={searchRef} value={query} onChange={setQuery} placeholder={t("settings.searchSettingsByTask")} aria-label={t("settings.searchSettingsByTask")} className="text-sm" />
          {nothing && (
            <EmptyState
              title={t("settings.noSettingsMatchYour")}
              description={t("settings.nothingMatchesClearThe", { searchQuery: query })}
              action={{ label: t("settings.clearSearch"), onClick: () => setQuery(""), variant: "primary" }}
              compact
            />
          )}
          <FilterContext.Provider value={deferred}>
            <div ref={bodyRef} className="space-y-6">
              <AppearanceSection />
              <AccessibilitySection />
              <NotificationsSection />
              <ClusterSection />
              <DataSection />
              <ColorsSection />
              <TerminalSection />
              <ExtensionsSection />
              <AiClientsSection />
              <ServerSection />
              <AboutSection />
            </div>
          </FilterContext.Provider>
        </div>
      </div>
    </div>
  );
}

export default memo(SettingsPage);
