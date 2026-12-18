// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What each entry of the extensions file adds, in words, as the editor's
 * text says it now: where an action shows and what it does, which list a
 * column is in, where a hotkey goes. Keys another key takes are named.
 */
import { AlertTriangle } from "lucide-react";
import { memo, type ReactNode } from "react";

import { whenText } from "@/components/extensions/actionDisplay";
import { hotkeyCommand, hotkeyNamespace, useColonCommands } from "@/components/extensions/hotkeyCommands";
import { Kbd } from "@/components/ui";
import { t } from "@/i18n";
import type { KindRegistry } from "@/kinds/registry";
import { type KeyConflict, keyLabel } from "@/lib/extension-keys";
import { DEFAULT_PANEL_HEIGHT, type ExtensionsFile, LINK_ICONS } from "@/lib/extensions";
import { isMac } from "@/lib/utils";

function host(url: string | undefined): string {
  if (!url) return "";
  const m = /^https?:\/\/([^/?#]+)/.exec(url);
  return m?.[1] ?? url;
}

function kindsText(kinds: readonly string[]): string {
  return kinds.includes("*") ? t("extensionsEditor.preview.everyKind") : kinds.join(", ");
}

/** A key of the file as people read it on this computer: ⇧1 on a Mac, Shift-1 elsewhere. */
const FileKey = ({ k }: { k: string }) => <Kbd>{keyLabel(k, isMac)}</Kbd>;

function Group({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (count === 0) return null;
  return (
    <div>
      <h4 className="kg-text-small font-medium text-content-secondary">{title} <span className="text-content-tertiary tabular-nums">{count}</span></h4>
      <ul className="mt-1 space-y-1">{children}</ul>
    </div>
  );
}

function Item({ name, what, when, extra }: { name: ReactNode; what: ReactNode; when?: string; extra?: ReactNode }) {
  return (
    <li className="kg-text-small text-content-secondary">
      <span className="font-medium text-content">{name}</span> {what}
      {extra}
      {when && <span className="block text-content-tertiary">{when}</span>}
    </li>
  );
}

const NO_ALIASES: Record<string, string> = {};

export const ExtensionsPreview = memo(function ExtensionsPreview({ file, conflicts, registry, localShell }: {
  file: ExtensionsFile;
  conflicts: readonly KeyConflict[];
  registry: KindRegistry;
  localShell: boolean;
}) {
  // The palette's ":" commands with this text's aliases, which hotkeys run.
  const commands = useColonCommands(file.aliases ?? NO_ALIASES);
  const actions = file.actions ?? [];
  const columns = file.columns ?? [];
  const aliases = Object.entries(file.aliases ?? {});
  const hotkeys = Object.entries(file.hotkeys ?? {});
  const links = file.links ?? [];
  const panels = file.panels ?? [];
  const origins = file.allowedOrigins ?? [];
  const total = actions.length + columns.length + aliases.length + hotkeys.length + links.length + panels.length;
  if (total === 0 && origins.length === 0) {
    return <p className="kg-text-small text-content-tertiary">{t("extensionsEditor.preview.nothing")}</p>;
  }
  return (
    <div className="space-y-3">
      {conflicts.length > 0 && (
        <div className="rounded-md border border-status-warning/40 bg-status-warning-muted px-3 py-2">
          <p className="flex items-center gap-1.5 kg-text-small font-medium text-content">
            <AlertTriangle className="size-3.5 text-status-warning" aria-hidden />
            {t("extensionsEditor.conflicts.title", { count: conflicts.length })}
          </p>
          <ul className="mt-1 space-y-0.5">
            {conflicts.map((c) => (
              <li key={`${c.key}:${c.entry}`} className="kg-text-small text-content-secondary">
                <FileKey k={c.key} /> {t("extensionsEditor.conflicts.item", { entry: c.entry, takenBy: c.takenBy })}
              </li>
            ))}
          </ul>
        </div>
      )}
      <Group title={t("extensionsEditor.preview.actions")} count={actions.length}>
        {actions.map((a, i) => (
          <Item
            key={`a${i}`}
            name={a.name}
            what={a.url
              ? t("extensionsEditor.preview.actionUrl", { host: host(a.url), kinds: kindsText(a.kinds) })
              : t(localShell ? "extensionsEditor.preview.actionRun" : "extensionsEditor.preview.actionCopy", { kinds: kindsText(a.kinds) })}
            extra={a.key && <> {t("extensionsEditor.preview.key")} <FileKey k={a.key} /></>}
            when={whenText(a.when)}
          />
        ))}
      </Group>
      <Group title={t("extensionsEditor.preview.hotkeys")} count={hotkeys.length}>
        {hotkeys.map(([key, h]) => {
          const hit = hotkeyCommand(h.command, commands);
          const ns = hotkeyNamespace(h.command);
          const what = ns
            ? t("extensionsEditor.preview.hotkeyNamespace", { command: h.command, namespace: ns })
            : !hit
            ? t("extensionsEditor.preview.hotkeyUnknown", { command: h.command })
            : "route" in hit.command.action
              ? t("extensionsEditor.preview.hotkeyKind", { command: h.command, kind: hit.command.desc })
              : t("extensionsEditor.preview.hotkeyPalette", { command: h.command });
          return (
            <Item
              key={key}
              name={<FileKey k={key} />}
              what={what}
              extra={h.description && <span className="text-content-tertiary"> · {h.description}</span>}
              when={whenText(h.when)}
            />
          );
        })}
      </Group>
      <Group title={t("extensionsEditor.preview.links")} count={links.length}>
        {links.map((l, i) => {
          const Icon = LINK_ICONS[l.icon ?? "link"] ?? LINK_ICONS.link!;
          return (
            <Item
              key={`l${i}`}
              name={<span className="inline-flex items-center gap-1"><Icon className="size-3.5 text-content-tertiary" aria-hidden />{l.label}</span>}
              what={t("extensionsEditor.preview.link", { host: host(l.url) })}
              when={whenText(l.when)}
            />
          );
        })}
      </Group>
      <Group title={t("extensionsEditor.preview.panels")} count={panels.length}>
        {panels.map((p, i) => (
          <Item
            key={`p${i}`}
            name={p.name}
            what={p.iframe
              ? t("extensionsEditor.preview.panelFrame", { kinds: kindsText(p.kinds), host: host(p.iframe), height: p.height || DEFAULT_PANEL_HEIGHT })
              : t("extensionsEditor.preview.panelFields", { kinds: kindsText(p.kinds), fields: (p.fields ?? []).map((f) => f.name).join(", ") })}
            when={whenText(p.when)}
          />
        ))}
      </Group>
      <Group title={t("extensionsEditor.preview.columns")} count={columns.length}>
        {columns.map((c, i) => (
          <Item key={`c${i}`} name={c.name} what={t("extensionsEditor.preview.column", { kind: c.kind, path: c.path })} when={whenText(c.when)} />
        ))}
      </Group>
      <Group title={t("extensionsEditor.preview.aliases")} count={aliases.length}>
        {aliases.map(([alias, target]) => {
          const kind = registry.resolve(target);
          return <Item key={alias} name={`:${alias}`} what={kind ? t("extensionsEditor.preview.alias", { kind: kind.builtin ? kind.label() : kind.kind }) : t("extensionsEditor.preview.aliasUnknown", { target })} />;
        })}
      </Group>
      {origins.length > 0 && (
        <p className="kg-text-small text-content-tertiary">{t("extensionsEditor.preview.origins", { list: origins.join(", ") })}</p>
      )}
    </div>
  );
});
