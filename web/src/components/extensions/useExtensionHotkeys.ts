// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";

import { keyIsElsewhere } from "@/components/data-list/useListKeyboard";
import { useExtensions, usePageScene } from "@/hooks/useExtensions";
import { parseResourcePath, RESOURCES_PATH } from "@/kinds/paths";
import { builtinKey, keyOf, type KeyPlace } from "@/lib/extension-keys";
import { whenMatches } from "@/lib/extensions";
import { HUB_PANELS } from "@/pages/hubs/panels";
import { useAppStore } from "@/stores/appStore";

import { hotkeyNamespace, hotkeyRoute, useColonCommands } from "./hotkeyCommands";

/** Whether the Clusters page (FleetPage) shows: /clusters on its first tab, or on a tab it doesn't have. */
function onFleetTab(pathname: string, search: string): boolean {
  if (pathname !== "/clusters") return false;
  const tab = new URLSearchParams(search).get("tab");
  return !tab || tab === "fleet" || !Object.hasOwn(HUB_PANELS.clusters, tab);
}

/**
 * The extensions file's hotkeys, everywhere: a key runs its command of the
 * palette's ":" (Shift-1 opens :dp). A command that opens no page by
 * itself (":ctx prod") opens the palette with it typed in. KubeGlass's own keys come first, and so does
 * an action's key on its kind's pages, so this listens last (on window, as
 * the key press bubbles) and leaves keys that were taken. ":ns shop"
 * switches to that namespace, as in the palette.
 */
export function useExtensionHotkeys(): void {
  const { data: ext } = useExtensions();
  const scene = usePageScene();
  const commands = useColonCommands();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const onObject = pathname.startsWith(`${RESOURCES_PATH}/`) && !!parseResourcePath(pathname.slice(RESOURCES_PATH.length + 1))?.name;
  const onClusters = onFleetTab(pathname, search);
  const latest = useRef({ ext, scene, commands, navigate, onObject, onClusters });
  useEffect(() => {
    latest.current = { ext, scene, commands, navigate, onObject, onClusters };
  });
  const has = Object.keys(ext?.hotkeys ?? {}).length > 0;
  useEffect(() => {
    if (!has) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || keyIsElsewhere(e)) return;
      const key = keyOf(e);
      if (!key) return;
      const { ext, scene, commands, navigate, onObject, onClusters } = latest.current;
      const hotkey = ext?.hotkeys?.[key];
      if (!hotkey) return;
      const places: KeyPlace[] = scene.kind ? [onObject ? "pages" : "lists"] : onClusters ? ["clusters"] : [];
      if (builtinKey(key, places) || !whenMatches(hotkey.when, scene)) return;
      e.preventDefault();
      const ns = hotkeyNamespace(hotkey.command);
      if (ns) {
        useAppStore.getState().setCurrentNamespace(ns);
        return;
      }
      const route = hotkeyRoute(hotkey.command, commands);
      if (route) void navigate(route);
      else useAppStore.getState().setCommandPaletteOpen(true, hotkey.command);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [has]);
}
