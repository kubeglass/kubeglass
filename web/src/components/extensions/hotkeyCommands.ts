// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A hotkey's command is one of the palette's ":" commands (colon.ts), so
 * a hotkey and the palette take the same ones: a kind's list with an
 * optional namespace (":po kube-system"), a page (":helm"), or one the
 * palette runs itself (":ctx prod", ":xray").
 */
import { useMemo } from "react";

import { type ColonCommand, colonCommands, parseColon } from "@/components/command-palette/colon";
import { useNavContext } from "@/hooks/ui/useNavContext";
import { useExtensions } from "@/hooks/useExtensions";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { navRouteVisible } from "@/lib/navigation";

/** The palette's ":" commands, built as the palette builds them; with aliases, those instead of the saved file's. */
export function useColonCommands(aliases?: Record<string, string>): ColonCommand[] {
  const registry = useKindRegistry();
  const { data: ext } = useExtensions();
  const navCtx = useNavContext();
  aliases ??= ext?.aliases;
  return useMemo(
    () => colonCommands({ kinds: registry.kinds, aliases, resolve: (name) => registry.resolve(name), visible: navRouteVisible(navCtx) }),
    [registry, aliases, navCtx],
  );
}

/** The ":" command a hotkey's command names, and what follows it; undefined when the palette has none by that name. */
export function hotkeyCommand(command: string, commands: readonly ColonCommand[]): { command: ColonCommand; arg: string } | undefined {
  const { word, arg } = parseColon(command);
  const found = commands.find((c) => c.cmd === word);
  return found && { command: found, arg };
}

/** The namespace ":ns shop" switches to, as in the palette; undefined for any other command, and for ":ns" alone (the Namespaces list). */
export function hotkeyNamespace(command: string): string | undefined {
  const { word, arg } = parseColon(command);
  return (word === "ns" || word === "namespace" || word === "namespaces") && arg ? arg : undefined;
}

/**
 * Where a hotkey goes by itself: the page its command opens, with the
 * namespace after it as the palette adds one. Undefined for a command the
 * palette runs (":ctx prod") or doesn't have; the palette opens with it
 * typed in instead. And undefined for ":ns shop", which switches namespace
 * (hotkeyNamespace).
 */
export function hotkeyRoute(command: string, commands: readonly ColonCommand[]): string | undefined {
  if (hotkeyNamespace(command)) return undefined;
  const hit = hotkeyCommand(command, commands);
  if (!hit || !("route" in hit.command.action)) return undefined;
  const { route, scoped } = hit.command.action;
  return scoped && hit.arg ? `${route}${route.includes("?") ? "&" : "?"}ns=${encodeURIComponent(hit.arg)}` : route;
}
