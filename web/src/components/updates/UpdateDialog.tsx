// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * How to update to the newest KubeGlass, the way this copy was installed:
 * the commands to run, each with a copy button, and what happens after.
 * The update banner, the user menu and Settings › About open it with
 * OPEN_UPDATE_EVENT; UpdateDialogHost, mounted once in App, shows it.
 */
import { Check, Copy, ExternalLink } from "lucide-react";
import { memo, useEffect, useState } from "react";

import { kubeToast } from "@/components/notifications/Toast";
import { Button } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { type UpdateStatus, useAvailableUpdate } from "@/hooks/settings/useUpdates";
import { useCopyToClipboard } from "@/hooks/ui/useCopyToClipboard";
import { useOnChange } from "@/hooks/useOnChange";
import { t } from "@/i18n";
import { OPEN_UPDATE_EVENT } from "@/lib/app-events";
import { formatDate } from "@/lib/date-format";

/** Opens the update dialog from anywhere. */
export function openUpdateDialog(): void {
  window.dispatchEvent(new Event(OPEN_UPDATE_EVENT));
}

/** A shell command with a button that copies it. */
function Command({ text }: { text: string }) {
  const { copied, copy } = useCopyToClipboard();
  const onCopy = async () => {
    if (!(await copy(text))) kubeToast.error(t("settings.aiClients.copyFailed"));
  };
  return (
    <div className="flex items-start gap-2 rounded-md bg-surface-inset py-1.5 pl-3 pr-1.5">
      {/* i18n-ignore */}
      <code className="min-w-0 flex-1 select-all break-all py-0.5 font-mono text-xs text-content">{text}</code>
      <Button
        size="xs"
        variant="ghost"
        onClick={() => void onCopy()}
        aria-label={t("updates.copyCommand", { command: text })}
        iconLeft={copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      >
        {copied ? t("common.copied") : t("common.copy")}
      </Button>
    </div>
  );
}

/** What to do for this copy's way of installing: a line before the commands, and one after. */
function steps(status: UpdateStatus): { before: string; after?: string } {
  const { install } = status;
  switch (install.method) {
    case "homebrew":
      return { before: t("updates.how.homebrew"), after: t("updates.after.restart") };
    case "helm":
      return { before: t("updates.how.helm"), after: t("updates.after.rollout") };
    case "docker":
      return { before: t("updates.how.docker", { image: install.image ?? "" }), after: t("updates.after.docker") };
    case "kubernetes":
      return { before: t("updates.how.kubernetes"), after: t("updates.after.rollout") };
    case "deb":
    case "rpm":
    case "apk":
      return install.commands?.length
        ? { before: t("updates.how.package", { kind: `.${install.method}` }), after: t("updates.after.restart") }
        : { before: t("updates.how.noFile") };
    case "binary":
      return install.downloadUrl
        ? { before: t("updates.how.binary"), after: t("updates.after.restart") }
        : { before: t("updates.how.noFile") };
    default:
      return { before: t("updates.how.noFile") };
  }
}

const LINK = "inline-flex items-center gap-1 text-xs text-content-link hover:underline";

export const UpdateDialog = memo(function UpdateDialog({ status, onClose }: { status: UpdateStatus; onClose: () => void }) {
  const { install } = status;
  const { before, after } = steps(status);
  const date = status.publishedAt ? formatDate(status.publishedAt) : "";
  return (
    <Dialog
      open
      onClose={onClose}
      title={t("updates.dialogTitle", { latest: status.latest ?? "" })}
      description={date
        ? t("updates.dialogIntro", { current: status.current, latest: status.latest ?? "", date })
        : t("updates.dialogIntroNoDate", { current: status.current })}
      size="lg"
    >
      <div className="space-y-3">
        <p className="text-xs leading-relaxed text-content-secondary">{before}</p>
        {install.commands?.map((c) => <Command key={c} text={c} />)}
        {install.method === "kubernetes" && install.image && <Command text={install.image} />}
        {install.method === "binary" && install.downloadUrl && (
          <a href={install.downloadUrl} className={LINK} rel="noopener noreferrer">
            {t("updates.download", { file: install.file ?? "" })}
          </a>
        )}
        {after && <p className="text-xs leading-relaxed text-content-secondary">{after}</p>}
        <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1">
          {status.notesUrl && (
            <a href={status.notesUrl} target="_blank" rel="noopener noreferrer" className={LINK}>
              {t("updates.notes", { latest: status.latest ?? "" })}
              <ExternalLink className="size-3" aria-hidden />
            </a>
          )}
          <a href={install.docsUrl} target="_blank" rel="noopener noreferrer" className={LINK}>
            {t("updates.otherWays")}
            <ExternalLink className="size-3" aria-hidden />
          </a>
        </div>
      </div>
      <Dialog.Footer>
        <Button onClick={onClose} variant="ghost">{t("common.close")}</Button>
      </Dialog.Footer>
    </Dialog>
  );
});

/** Shows UpdateDialog when OPEN_UPDATE_EVENT fires and a newer release is out. */
export const UpdateDialogHost = memo(function UpdateDialogHost() {
  const [open, setOpen] = useState(false);
  const status = useAvailableUpdate();
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_UPDATE_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_UPDATE_EVENT, onOpen);
  }, []);
  // Closed for good when the release goes (checks turned off), so it doesn't
  // open by itself when one is out again.
  const available = !!status;
  useOnChange(available, (now) => { if (!now) setOpen(false); });
  if (!open || !status) return null;
  return <UpdateDialog status={status} onClose={() => setOpen(false)} />;
});
