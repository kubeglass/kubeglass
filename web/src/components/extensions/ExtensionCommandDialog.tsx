// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The command of an extensions file action, exactly as it will run: with
 * --local-shell it runs in a new terminal tab on this computer when you
 * say so, and otherwise it is copied. A command with {container} on an
 * object with several containers asks which one first. A command with a
 * value no quoting makes safe (a control character) can't be run or copied.
 */
import { AlertTriangle, Copy, SquareTerminal } from "lucide-react";
import { useId, useState } from "react";

import { copyText } from "@/components/resource-list/copyText";
import { Button, Select } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { useOnClusterSwitch } from "@/hooks/cluster/useOnClusterSwitch";
import { t } from "@/i18n";
import { useClusterMarks } from "@/lib/cluster-marks";
import { commandIsSafe, fillCommand, usesContainer } from "@/lib/extensions";
import { useAppStore } from "@/stores/appStore";

import { type CommandRequest, runInLocalShell, useCommandDialog } from "./runCommand";

export function ExtensionCommandDialog() {
  const request = useCommandDialog((s) => s.request);
  const close = useCommandDialog((s) => s.close);
  if (!request) return null;
  return <CommandDialog key={`${request.action.name}/${request.obj.namespace ?? ""}/${request.obj.name}`} request={request} onClose={close} />;
}

function CommandDialog({ request, onClose }: { request: CommandRequest; onClose: () => void }) {
  const { action, obj, context } = request;
  const marks = useClusterMarks(context);
  // The shell starts on the open cluster; for another cluster's object the command names that one ({context}).
  const shellMarks = useClusterMarks();
  const shellContext = useAppStore((s) => s.currentContext) || context;
  // A cluster marked read-only gets no shells (middleware.ReadOnly) and no commands from one, so the command is only copied.
  const readOnly = marks.readOnly ? context : shellMarks.readOnly ? shellContext : undefined;
  const mode = request.mode === "run" && readOnly ? "copy" : request.mode;
  const containers = obj.containers ?? [];
  const pick = usesContainer(action.command) && containers.length > 1;
  // The dialog is keyed by object, so this starts again for each one.
  const [container, setContainer] = useState(containers[0] ?? "");
  const filled = fillCommand(action.command ?? "", { ...obj, container: container || undefined }, context);
  const { command, refused } = filled;
  const safe = commandIsSafe(filled);
  const quoted = filled.quoted.filter((p) => !refused.control.includes(p) && !refused.nested.includes(p) && !refused.option.includes(p));
  const commandId = useId();
  // Its object and command are the cluster's it opened on: it closes when the tab switches.
  useOnClusterSwitch(true, onClose);

  const run = () => {
    if (!safe) return;
    runInLocalShell(command, action.name);
    onClose();
  };
  const copy = () => {
    if (!safe) return;
    copyText(command);
    onClose();
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={action.name}
      description={mode === "run" ? t("extensions.run.runDescription", { context: shellContext }) : t("extensions.run.copyDescription")}
      size="lg"
    >
      <div className="space-y-3">
        {pick && (
          <Select
            label={t("extensions.run.container")}
            value={container}
            onChange={setContainer}
            options={containers.map((c) => ({ value: c, label: c }))}
            className="h-8 text-sm"
          />
        )}
        <div>
          <p id={commandId} className="mb-1 text-xs font-medium text-content-secondary">{t("extensions.run.command")}</p>
          {/* Wraps instead of scrolling sideways, so the whole command is in view. */}
          <pre aria-labelledby={commandId} className="max-h-64 overflow-y-auto whitespace-pre-wrap break-all rounded-md border border-border bg-surface-inset p-3 font-mono text-xs text-content">{command}</pre>
        </div>
        {request.mode === "run" && readOnly && <p className="text-xs text-content-secondary">{t("extensions.run.readOnly", { context: readOnly })}</p>}
        {mode === "run" && marks.production && (
          <p className="flex items-start gap-2 rounded-md border border-status-error/40 bg-status-error-muted px-3 py-2 text-xs text-content">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-error" aria-hidden />
            <span>{t("extensions.run.production", { context })}</span>
          </p>
        )}
        {refused.control.length > 0 && (
          <p role="alert" className="flex items-start gap-2 rounded-md border border-status-error/40 bg-status-error-muted px-3 py-2 text-xs text-content">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-error" aria-hidden />
            <span>{t("extensions.run.refusedControl", { placeholders: refused.control.join(", "), count: refused.control.length })}</span>
          </p>
        )}
        {refused.nested.length > 0 && (
          <p role="alert" className="flex items-start gap-2 rounded-md border border-status-error/40 bg-status-error-muted px-3 py-2 text-xs text-content">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-error" aria-hidden />
            <span>{t("extensions.run.refusedNested", { placeholders: refused.nested.join(", "), count: refused.nested.length })}</span>
          </p>
        )}
        {refused.option.length > 0 && (
          <p role="alert" className="flex items-start gap-2 rounded-md border border-status-error/40 bg-status-error-muted px-3 py-2 text-xs text-content">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-error" aria-hidden />
            <span>{t("extensions.run.refusedOption", { placeholders: refused.option.join(", "), count: refused.option.length })}</span>
          </p>
        )}
        {quoted.length > 0 && (
          <p className="flex items-start gap-2 rounded-md border border-status-warning/40 bg-status-warning-muted px-3 py-2 text-xs text-content">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-warning" aria-hidden />
            <span>{t("extensions.run.quoted", { placeholders: quoted.join(", "), count: quoted.length })}</span>
          </p>
        )}
      </div>
      <Dialog.Footer>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        {mode === "run" ? (
          <>
            <Button onClick={copy} disabled={!safe} iconLeft={<Copy className="size-3.5" />}>{t("common.copy")}</Button>
            <Button variant="primary" onClick={run} disabled={!safe} iconLeft={<SquareTerminal className="size-3.5" />}>{t("extensions.run.run")}</Button>
          </>
        ) : (
          <Button variant="primary" onClick={copy} disabled={!safe} iconLeft={<Copy className="size-3.5" />}>{t("common.copy")}</Button>
        )}
      </Dialog.Footer>
    </Dialog>
  );
}
