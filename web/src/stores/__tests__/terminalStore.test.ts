// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { signOut } from '@/lib/auth';
import { clusterColor } from '@/lib/cluster-colors';
import { useAppStore } from '@/stores/appStore';

import { useTerminalStore } from '../terminalStore';

const getState = () => useTerminalStore.getState();

function resetStore() {
  useTerminalStore.setState({
    sessions: [],
    activeSessionId: null,
    layout: 'tabs',
    splitRatios: {},
    panelHeight: 300,
    isFullscreen: false,
    isPanelOpen: false,
    globalFontSize: 12,
    copyOnSelect: false,
    scrollbackLines: 3000,
    bellStyle: 'none',
    cursorStyle: 'bar',
    cursorBlink: true,
    userCommands: [],
    recentCommands: [],
    commandHistory: {},
    recentConnections: [],
    profiles: [],
    recordings: [],
    broadcastMode: false,
    broadcastTargets: [],
    focusedPaneId: null,
    zoomedPaneId: null,
  });
}

beforeEach(() => {
  resetStore();
});


function addTestSession(overrides: Partial<{ id: string; label: string; namespace: string; pod: string; container: string; clusterContext: string }> = {}) {
  getState().addSession({
    id: overrides.id ?? 'test-1',
    label: overrides.label ?? 'Test',
    namespace: overrides.namespace,
    pod: overrides.pod,
    container: overrides.container,
    clusterContext: overrides.clusterContext,
  });
}

//  Session Management

describe('Session Management', () => {
  // Over plain HTTP at a name other than localhost (an Ingress without TLS, a LAN address) the page
  // isn't a secure context, and browsers leave crypto.randomUUID out: no dock tab opened.
  it("opens a tab where crypto.randomUUID is missing", () => {
    Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
    try {
      getState().requestPodLogs("shop", "web-1");
      getState().saveProfile("work");
    } finally {
      delete (crypto as { randomUUID?: unknown }).randomUUID;
    }
    const tab = getState().sessions.find((s) => s.type === "pod-logs");
    expect(tab?.id).toMatch(/^term-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(getState().profiles.some((p) => p.name === "work")).toBe(true);
    expect(typeof crypto.randomUUID).toBe("function");
  });

  it('addSession creates a new session and activates it', () => {
    addTestSession({ id: 's1', label: 'First' });

    const state = getState();
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]!.id).toBe('s1');
    expect(state.sessions[0]!.label).toBe('First');
    expect(state.activeSessionId).toBe('s1');
    expect(state.isPanelOpen).toBe(true);
    expect(state.focusedPaneId).toBe('s1');
  });

  it("addSession puts a session on the cluster that is open", () => {
    useAppStore.setState({ currentContext: "lab" });
    addTestSession({ id: 's1' });
    expect(getState().sessions[0]!.clusterContext).toBe('lab');
    useAppStore.setState({ currentContext: "" });
    addTestSession({ id: 's2' });
    // Unknown, which no context's name can be (k3s's is "default").
    expect(getState().sessions[1]!.clusterContext).toBe('');
    useAppStore.setState({ currentContext: "default" });
    getState().openObjectTab("yaml-edit", { kind: "Deployment", plural: "deployments", group: "apps", namespace: "shop", name: "web" });
    expect(getState().sessions[2]!.clusterContext).toBe('default');
  });

  it('addSession assigns a cluster color', () => {
    addTestSession({ id: 's1', clusterContext: 'prod' });
    const session = getState().sessions[0]!;
    expect(session.clusterColor).toBeTruthy();
    expect(typeof session.clusterColor).toBe('string');
  });

  it('addSession tracks recent connection when namespace+pod provided', () => {
    addTestSession({ id: 's1', namespace: 'default', pod: 'nginx-abc', container: 'web' });
    expect(getState().recentConnections).toHaveLength(1);
    expect(getState().recentConnections[0]!.pod).toBe('nginx-abc');
  });

  it('removeSession removes the session and re-activates another', () => {
    addTestSession({ id: 's1', label: 'First' });
    addTestSession({ id: 's2', label: 'Second' });

    getState().removeSession('s2');

    const state = getState();
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]!.id).toBe('s1');
    expect(state.activeSessionId).toBe('s1');
  });

  it('removeSession with active session activates the first remaining', () => {
    addTestSession({ id: 's1' });
    addTestSession({ id: 's2' });
    addTestSession({ id: 's3' });

    // s3 is active (last added). Remove it.
    getState().removeSession('s3');
    expect(getState().activeSessionId).toBe('s1');
  });

  it('removeSession of last session closes the panel', () => {
    addTestSession({ id: 's1' });
    getState().removeSession('s1');

    const state = getState();
    expect(state.sessions).toHaveLength(0);
    expect(state.activeSessionId).toBeNull();
    expect(state.isPanelOpen).toBe(false);
    expect(state.isFullscreen).toBe(false);
  });

  it('removeSession removes session from broadcastTargets', () => {
    addTestSession({ id: 's1' });
    addTestSession({ id: 's2' });
    getState().setBroadcastTargets(['s1', 's2']);

    getState().removeSession('s2');
    expect(getState().broadcastTargets).toEqual(['s1']);
  });

  it('renameSession updates label and customLabel', () => {
    addTestSession({ id: 's1', label: 'Old' });
    getState().renameSession('s1', 'Renamed');

    const session = getState().sessions[0]!;
    expect(session.label).toBe('Renamed');
    expect(session.customLabel).toBe('Renamed');
  });

  it('duplicateSession creates a copy with a new id', () => {
    addTestSession({ id: 's1', label: 'Original', namespace: 'ns', pod: 'pod1' });
    const newId = getState().duplicateSession('s1');

    expect(newId).toBeTruthy();
    expect(newId).not.toBe('s1');
    expect(getState().sessions).toHaveLength(2);

    const dup = getState().sessions.find((s) => s.id === newId);
    expect(dup).toBeDefined();
    expect(dup!.label).toContain('(copy)');
    expect(dup!.customLabel).toBeUndefined();
  });

  it('duplicateSession returns null for nonexistent session', () => {
    const result = getState().duplicateSession('nonexistent');
    expect(result).toBeNull();
  });

  it('clearAllSessions removes everything', () => {
    addTestSession({ id: 's1' });
    addTestSession({ id: 's2' });
    getState().setBroadcastMode(true);

    getState().clearAllSessions();

    const state = getState();
    expect(state.sessions).toHaveLength(0);
    expect(state.activeSessionId).toBeNull();
    expect(state.isPanelOpen).toBe(false);
    expect(state.isFullscreen).toBe(false);
    expect(state.broadcastMode).toBe(false);
    expect(state.broadcastTargets).toEqual([]);
    expect(state.focusedPaneId).toBeNull();
    expect(state.zoomedPaneId).toBeNull();
  });

  it('setActiveSession updates active and focused pane', () => {
    addTestSession({ id: 's1' });
    addTestSession({ id: 's2' });

    getState().setActiveSession('s1');
    expect(getState().activeSessionId).toBe('s1');
    expect(getState().focusedPaneId).toBe('s1');
  });

  it('reorderSessions moves a session from one index to another', () => {
    addTestSession({ id: 's1', label: 'A' });
    addTestSession({ id: 's2', label: 'B' });
    addTestSession({ id: 's3', label: 'C' });

    getState().reorderSessions(0, 2);
    const ids = getState().sessions.map((s) => s.id);
    expect(ids).toEqual(['s2', 's3', 's1']);
  });

  it('updateSession merges partial updates', () => {
    addTestSession({ id: 's1' });
    getState().updateSession('s1', { connected: true, fontSize: 16 });

    const session = getState().sessions[0]!;
    expect(session.connected).toBe(true);
    expect(session.fontSize).toBe(16);
  });
});

//  Layout

describe('Layout', () => {
  it('setLayout changes layout mode', () => {
    getState().setLayout('split-h');
    expect(getState().layout).toBe('split-h');
  });

  it('setSplitRatio stores a ratio for a key', () => {
    getState().setSplitRatio('main', 0.6);
    expect(getState().splitRatios.main).toBe(0.6);
  });

  it('setPanelHeight updates height', () => {
    getState().setPanelHeight(500);
    expect(getState().panelHeight).toBe(500);
  });

  it('setFullscreen toggles fullscreen', () => {
    getState().setFullscreen(true);
    expect(getState().isFullscreen).toBe(true);
    getState().setFullscreen(false);
    expect(getState().isFullscreen).toBe(false);
  });

  it('setPanelOpen toggles panel', () => {
    getState().setPanelOpen(true);
    expect(getState().isPanelOpen).toBe(true);
  });
});

//  Pane Focus

describe('Pane Focus', () => {
  it('setFocusedPane sets the focused pane', () => {
    getState().setFocusedPane('p1');
    expect(getState().focusedPaneId).toBe('p1');
  });

  it('setZoomedPane toggles zoom (zoom on, then off)', () => {
    getState().setZoomedPane('p1');
    expect(getState().zoomedPaneId).toBe('p1');
    // Calling again with same id toggles off
    getState().setZoomedPane('p1');
    expect(getState().zoomedPaneId).toBeNull();
  });

  it('setZoomedPane switches to a different pane', () => {
    getState().setZoomedPane('p1');
    getState().setZoomedPane('p2');
    expect(getState().zoomedPaneId).toBe('p2');
  });

  it('focusNextPane cycles forward through sessions', () => {
    addTestSession({ id: 's1' });
    addTestSession({ id: 's2' });
    addTestSession({ id: 's3' });

    getState().setFocusedPane('s1');
    getState().focusNextPane();
    expect(getState().focusedPaneId).toBe('s2');

    getState().focusNextPane();
    expect(getState().focusedPaneId).toBe('s3');

    // Wraps around
    getState().focusNextPane();
    expect(getState().focusedPaneId).toBe('s1');
  });

  it('focusPrevPane cycles backward through sessions', () => {
    addTestSession({ id: 's1' });
    addTestSession({ id: 's2' });
    addTestSession({ id: 's3' });

    getState().setFocusedPane('s1');
    // From s1 (index 0), going prev should wrap to s3
    getState().focusPrevPane();
    expect(getState().focusedPaneId).toBe('s3');

    getState().focusPrevPane();
    expect(getState().focusedPaneId).toBe('s2');
  });

  it('focusNextPane is a no-op with no sessions', () => {
    getState().focusNextPane();
    expect(getState().focusedPaneId).toBeNull();
  });
});

//  Settings

describe('Settings', () => {
  it('setGlobalFontSize sets a valid font size', () => {
    getState().setGlobalFontSize(16);
    expect(getState().globalFontSize).toBe(16);
  });

  it('setGlobalFontSize clamps below minimum (9)', () => {
    getState().setGlobalFontSize(5);
    expect(getState().globalFontSize).toBe(9);
  });

  it('setGlobalFontSize clamps above maximum (24)', () => {
    getState().setGlobalFontSize(30);
    expect(getState().globalFontSize).toBe(24);
  });

  it('setCopyOnSelect toggles copy on select', () => {
    getState().setCopyOnSelect(true);
    expect(getState().copyOnSelect).toBe(true);
  });

  it('setScrollbackLines updates scrollback', () => {
    getState().setScrollbackLines(5000);
    expect(getState().scrollbackLines).toBe(5000);
  });

  it('setBellStyle updates bell style', () => {
    getState().setBellStyle('visual');
    expect(getState().bellStyle).toBe('visual');
  });

  it('setCursorStyle updates cursor style', () => {
    getState().setCursorStyle('block');
    expect(getState().cursorStyle).toBe('block');
  });

  it('setCursorBlink toggles cursor blink', () => {
    getState().setCursorBlink(false);
    expect(getState().cursorBlink).toBe(false);
  });
});

//  Quick Commands

describe('Quick commands', () => {
  it('addUserCommand appends a command with isCustom flag', () => {
    getState().addUserCommand({ id: 'test-1', label: 'List pods', cmd: 'kubectl get pods\n' });
    const cmds = getState().userCommands;
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.label).toBe('List pods');
    expect(cmds[0]!.isCustom).toBe(true);
  });

  it('removeUserCommand removes by id', () => {
    getState().addUserCommand({ id: 'r1', label: 'A', cmd: 'a\n' });
    getState().addUserCommand({ id: 'r2', label: 'B', cmd: 'b\n' });
    getState().removeUserCommand('r1');

    expect(getState().userCommands).toHaveLength(1);
    expect(getState().userCommands[0]!.label).toBe('B');
  });

  it('updateUserCommand replaces the matching command', () => {
    getState().addUserCommand({ id: 'u1', label: 'Old', cmd: 'old\n' });
    getState().updateUserCommand('u1', { id: 'u1', label: 'Old', cmd: 'new\n', description: 'updated' });

    const cmd = getState().userCommands[0]!;
    expect(cmd.cmd).toBe('new\n');
    expect(cmd.description).toBe('updated');
    expect(cmd.isCustom).toBe(true);
  });

  it('addUserCommand deduplicates by label', () => {
    getState().addUserCommand({ id: 'dup1', label: 'same', cmd: 'first\n' });
    getState().addUserCommand({ id: 'dup2', label: 'same', cmd: 'second\n' });
    const cmds = getState().userCommands;
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.cmd).toBe('second\n');
  });

  it('addRecentCommand prepends and deduplicates', () => {
    getState().addRecentCommand('ls');
    getState().addRecentCommand('pwd');
    getState().addRecentCommand('ls'); // duplicate - should move to front

    const recent = getState().recentCommands;
    expect(recent[0]).toBe('ls');
    expect(recent[1]).toBe('pwd');
    expect(recent).toHaveLength(2);
  });

  it('addRecentCommand caps at 50 entries', () => {
    for (let i = 0; i < 60; i++) {
      getState().addRecentCommand(`cmd-${i}`);
    }
    expect(getState().recentCommands).toHaveLength(50);
  });

  it('addCommandToHistory stores per-session history capped at 100', () => {
    for (let i = 0; i < 110; i++) {
      getState().addCommandToHistory('sess-1', `cmd-${i}`);
    }
    const history = getState().commandHistory['sess-1']!;
    expect(history).toHaveLength(100);
    // Most recent first
    expect(history[0]).toBe('cmd-109');
  });
});

//  Recent Connections

describe('Recent Connections', () => {
  it('addRecentConnection stores a connection', () => {
    getState().addRecentConnection({
      namespace: 'default',
      pod: 'nginx',
      clusterContext: 'minikube',
      lastUsed: Date.now(),
    });
    expect(getState().recentConnections).toHaveLength(1);
  });

  it('addRecentConnection deduplicates by composite key', () => {
    const conn = {
      namespace: 'default',
      pod: 'nginx',
      container: 'web',
      clusterContext: 'minikube',
      lastUsed: 1000,
    };
    getState().addRecentConnection(conn);
    getState().addRecentConnection({ ...conn, lastUsed: 2000 });

    expect(getState().recentConnections).toHaveLength(1);
    expect(getState().recentConnections[0]!.lastUsed).toBe(2000);
  });

  it('addRecentConnection caps at 20 entries', () => {
    for (let i = 0; i < 25; i++) {
      getState().addRecentConnection({
        namespace: 'ns',
        pod: `pod-${i}`,
        clusterContext: 'ctx',
        lastUsed: Date.now(),
      });
    }
    expect(getState().recentConnections).toHaveLength(20);
  });

  it('clearRecentConnections empties the list', () => {
    getState().addRecentConnection({
      namespace: 'ns',
      pod: 'p',
      clusterContext: 'ctx',
      lastUsed: Date.now(),
    });
    getState().clearRecentConnections();
    expect(getState().recentConnections).toHaveLength(0);
  });
});

//  Profiles

describe('Profiles', () => {
  it('saveProfile creates a profile from current state', () => {
    getState().setLayout('grid');
    addTestSession({ id: 's1', namespace: 'ns', pod: 'pod1', clusterContext: 'prod' });

    const id = getState().saveProfile('My Profile');

    expect(id).toMatch(/^profile-/);
    const profiles = getState().profiles;
    expect(profiles).toHaveLength(1);
    expect(profiles[0]!.name).toBe('My Profile');
    expect(profiles[0]!.layout).toBe('grid');
    expect(profiles[0]!.sessions).toHaveLength(1);
    expect(profiles[0]!.sessions[0]!.namespace).toBe('ns');
  });

  it('deleteProfile removes a profile', () => {
    const id = getState().saveProfile('To Delete');
    getState().deleteProfile(id);
    expect(getState().profiles).toHaveLength(0);
  });
});

//  Broadcast

describe('Broadcast', () => {
  it('setBroadcastMode enables and targets all sessions', () => {
    addTestSession({ id: 's1' });
    addTestSession({ id: 's2' });

    getState().setBroadcastMode(true);

    expect(getState().broadcastMode).toBe(true);
    expect(getState().broadcastTargets).toEqual(['s1', 's2']);
  });

  it('setBroadcastMode disable clears targets', () => {
    addTestSession({ id: 's1' });
    getState().setBroadcastMode(true);
    getState().setBroadcastMode(false);

    expect(getState().broadcastMode).toBe(false);
    expect(getState().broadcastTargets).toEqual([]);
  });

  it('toggleBroadcastTarget adds then removes a target', () => {
    getState().toggleBroadcastTarget('s1');
    expect(getState().broadcastTargets).toContain('s1');

    getState().toggleBroadcastTarget('s1');
    expect(getState().broadcastTargets).not.toContain('s1');
  });

  it('setBroadcastTargets sets explicit targets', () => {
    getState().setBroadcastTargets(['a', 'b', 'c']);
    expect(getState().broadcastTargets).toEqual(['a', 'b', 'c']);
  });
});

//  Recordings

describe('Recordings', () => {
  it('startRecording creates a recording and marks session as recording', () => {
    addTestSession({ id: 's1' });
    const recId = getState().startRecording('s1', 80, 24);

    expect(recId).toMatch(/^rec-/);
    const recordings = getState().recordings;
    expect(recordings).toHaveLength(1);
    expect(recordings[0]!.sessionId).toBe('s1');
    expect(recordings[0]!.width).toBe(80);
    expect(recordings[0]!.height).toBe(24);
    expect(recordings[0]!.entries).toEqual([]);

    const session = getState().sessions.find((s) => s.id === 's1');
    expect(session!.isRecording).toBe(true);
  });

  it('stopRecording sets endedAt and clears isRecording on session', () => {
    addTestSession({ id: 's1' });
    const recId = getState().startRecording('s1', 80, 24);
    getState().stopRecording(recId);

    const rec = getState().recordings[0]!;
    expect(rec.endedAt).toBeDefined();
    expect(rec.endedAt).toBeGreaterThan(0);

    const session = getState().sessions.find((s) => s.id === 's1');
    expect(session!.isRecording).toBe(false);
  });

  it('addRecordingEntry appends entries with time offset', () => {
    addTestSession({ id: 's1' });
    const recId = getState().startRecording('s1', 80, 24);

    getState().addRecordingEntry(recId, 'o', 'hello');
    getState().addRecordingEntry(recId, 'r', '120x40');

    const entries = getState().recordings[0]!.entries;
    expect(entries).toHaveLength(2);
    expect(entries[0]!.type).toBe('o');
    expect(entries[0]!.data).toBe('hello');
    expect(entries[1]!.type).toBe('r');
    expect(typeof entries[0]!.time).toBe('number');
  });

  it('deleteRecording removes the recording', () => {
    addTestSession({ id: 's1' });
    const recId = getState().startRecording('s1', 80, 24);
    getState().deleteRecording(recId);

    expect(getState().recordings).toHaveLength(0);
  });
});

//  Cluster Colors

describe('Cluster Colors', () => {
  it("getOrAssignClusterColor gives the cluster's color: the one picked for it, else its name's", () => {
    expect(getState().getOrAssignClusterColor('production')).toBe(clusterColor('production', undefined, false).border);
    useAppStore.getState().setClusterMark('production', { color: 'red' });
    expect(getState().getOrAssignClusterColor('production')).toBe(clusterColor('production', 'red', false).border);
    useAppStore.getState().setClusterMark('production', { color: undefined });
  });

  it('getOrAssignClusterColor returns the same color on subsequent calls', () => {
    const first = getState().getOrAssignClusterColor('staging');
    const second = getState().getOrAssignClusterColor('staging');
    expect(first).toBe(second);
  });

  it('different clusters can receive different colors', () => {
    const c1 = getState().getOrAssignClusterColor('cluster-alpha');
    const c2 = getState().getOrAssignClusterColor('cluster-beta');
    // They may be the same due to hash collisions, but both should be valid hex colors
    expect(c1).toMatch(/^#[0-9a-f]{6}$/i);
    expect(c2).toMatch(/^#[0-9a-f]{6}$/i);
  });
});

//  Command Block Cap (memory optimization)

describe('Command Block Cap', () => {
  it('addCommandBlock stores blocks for a session', () => {
    addTestSession({ id: 'cap-test' });
    getState().addCommandBlock('cap-test', {
      id: 'b1',
      promptStart: 0,
      commandStart: 1,
      outputStart: 2,
      startTime: Date.now(),
    });
    expect(getState().commandBlocks['cap-test']).toHaveLength(1);
  });

  it('caps command blocks at 200 per session', () => {
    addTestSession({ id: 'cap-session' });
    for (let i = 0; i < 220; i++) {
      getState().addCommandBlock('cap-session', {
        id: `block-${i}`,
        promptStart: i * 10,
        commandStart: i * 10 + 1,
        outputStart: i * 10 + 2,
        startTime: Date.now() + i,
      });
    }
    const blocks = getState().commandBlocks['cap-session'] ?? [];
    expect(blocks.length).toBeLessThanOrEqual(200);
    // The most recent blocks should be retained (tail of the array).
    expect(blocks[blocks.length - 1]!.id).toBe('block-219');
    // Oldest blocks should be evicted.
    expect(blocks.find((b) => b.id === 'block-0')).toBeUndefined();
  });

  it('does not trim when under the cap', () => {
    addTestSession({ id: 'under-cap' });
    for (let i = 0; i < 50; i++) {
      getState().addCommandBlock('under-cap', {
        id: `b-${i}`,
        promptStart: i,
        commandStart: i + 1,
        outputStart: i + 2,
        startTime: Date.now() + i,
      });
    }
    expect(getState().commandBlocks['under-cap']).toHaveLength(50);
  });
});

//  Pin Sessions

describe('togglePinSession', () => {
  it('pins and unpins a session', () => {
    addTestSession({ id: 'pin-1' });
    expect(getState().sessions[0]!.pinned).toBeFalsy();
    getState().togglePinSession('pin-1');
    expect(getState().sessions[0]!.pinned).toBe(true);
    getState().togglePinSession('pin-1');
    expect(getState().sessions[0]!.pinned).toBe(false);
  });

  it('pinned sessions resist removal', () => {
    addTestSession({ id: 'pin-protect' });
    getState().togglePinSession('pin-protect');
    getState().removeSession('pin-protect');
    expect(getState().sessions).toHaveLength(1);
    expect(getState().sessions[0]!.id).toBe('pin-protect');
  });
});

//  Pending Exec

describe('requestPodExec and clearPendingExec', () => {
  it('sets and clears pending exec request', () => {
    getState().requestPodExec('default', 'nginx-abc', 'nginx');
    expect(getState().pendingExecRequest).toEqual({
      namespace: 'default',
      pod: 'nginx-abc',
      container: 'nginx',
    });
    expect(getState().isPanelOpen).toBe(true);
    getState().clearPendingExec();
    expect(getState().pendingExecRequest).toBeNull();
  });
});

//  Theme actions

describe('Custom Themes', () => {
  const theme = { id: 'my-theme', name: 'My Theme', background: '#000', foreground: '#fff', cursor: '#f00' };

  it('addCustomTheme', () => {
    getState().addCustomTheme(theme as never);
    expect(getState().customThemes).toHaveLength(1);
    expect(getState().customThemes[0]!.id).toBe('my-theme');
  });

  it('updateCustomTheme', () => {
    getState().addCustomTheme(theme as never);
    getState().updateCustomTheme('my-theme', { name: 'Updated' });
    expect(getState().customThemes[0]!.name).toBe('Updated');
  });

  it('deleteCustomTheme', () => {
    getState().addCustomTheme(theme as never);
    getState().deleteCustomTheme('my-theme');
    expect(getState().customThemes).toHaveLength(0);
  });

  it('deleteCustomTheme resets activeThemeId if deleted theme was active', () => {
    getState().addCustomTheme(theme as never);
    getState().setActiveTheme('my-theme');
    getState().deleteCustomTheme('my-theme');
    expect(getState().activeThemeId).toBe('dark');
  });

  it('setActiveTheme', () => {
    getState().setActiveTheme('solarized');
    expect(getState().activeThemeId).toBe('solarized');
  });
});

//  Notification, tmux and vim settings

describe('terminal settings setters', () => {
  it('setNotifyOnCompletion', () => {
    getState().setNotifyOnCompletion(true);
    expect(getState().notifyOnCompletion).toBe(true);
  });

  it('setNotifyThresholdSeconds clamps to >= 0', () => {
    getState().setNotifyThresholdSeconds(30);
    expect(getState().notifyThresholdSeconds).toBe(30);
    getState().setNotifyThresholdSeconds(-5);
    expect(getState().notifyThresholdSeconds).toBe(0);
  });

  it('setWordSeparators', () => {
    getState().setWordSeparators(' .:;');
    expect(getState().wordSeparators).toBe(' .:;');
  });


  it('setTmuxEnabled', () => {
    getState().setTmuxEnabled(true);
    expect(getState().tmuxEnabled).toBe(true);
  });

  it('setVimModeEnabled', () => {
    getState().setVimModeEnabled(true);
    expect(getState().vimModeEnabled).toBe(true);
  });

  it('setLineHeight clamps between 1.0 and 2.0', () => {
    getState().setLineHeight(1.5);
    expect(getState().lineHeight).toBe(1.5);
    getState().setLineHeight(0.5);
    expect(getState().lineHeight).toBe(1.0);
    getState().setLineHeight(3.0);
    expect(getState().lineHeight).toBe(2.0);
  });

  it('setTabGroupMode', () => {
    getState().setTabGroupMode('grouped');
    expect(getState().tabGroupMode).toBe('grouped');
    getState().setTabGroupMode('flat');
    expect(getState().tabGroupMode).toBe('flat');
  });
});

//  Command Block Updates & Snapshots

describe('updateCommandBlock', () => {
  it('updates a specific command block by ID', () => {
    addTestSession({ id: 'ucb-session' });
    getState().addCommandBlock('ucb-session', {
      id: 'block-1',
      promptStart: 0,
      commandStart: 1,
      outputStart: 2,
      startTime: Date.now(),
    });
    getState().updateCommandBlock('ucb-session', 'block-1', { outputEnd: 100 } as never);
    const blocks = getState().commandBlocks['ucb-session'] ?? [];
    expect((blocks[0] as unknown as Record<string, unknown>).outputEnd).toBe(100);
  });
});


describe('Quick Command Actions', () => {
  it('addUserCommand appends a custom command', () => {
    getState().addUserCommand({ label: 'my-cmd', command: 'echo hi' } as never);
    const cmds = getState().userCommands;
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.label).toBe('my-cmd');
    expect((cmds[0] as unknown as Record<string, unknown>).isCustom).toBe(true);
  });

  it('removeUserCommand removes by id', () => {
    getState().addUserCommand({ id: 'cmd-a', label: 'cmd-a', command: 'a' } as never);
    getState().addUserCommand({ id: 'cmd-b', label: 'cmd-b', command: 'b' } as never);
    getState().removeUserCommand('cmd-a');
    expect(getState().userCommands).toHaveLength(1);
    expect(getState().userCommands[0]!.label).toBe('cmd-b');
  });

  it('updateUserCommand updates an existing command by id', () => {
    getState().addUserCommand({ id: 'cmd-x', label: 'cmd-x', command: 'old' } as never);
    getState().updateUserCommand('cmd-x', { id: 'cmd-x', label: 'cmd-x', command: 'new' } as never);
    expect((getState().userCommands[0] as unknown as Record<string, unknown>).command).toBe('new');
    expect((getState().userCommands[0] as unknown as Record<string, unknown>).isCustom).toBe(true);
  });

  it('addRecentCommand adds to front and deduplicates', () => {
    getState().addRecentCommand('ls');
    getState().addRecentCommand('pwd');
    getState().addRecentCommand('ls');
    expect(getState().recentCommands[0]).toBe('ls');
    expect(getState().recentCommands[1]).toBe('pwd');
    expect(getState().recentCommands).toHaveLength(2);
  });

  it('addRecentCommand caps at 50 entries', () => {
    for (let i = 0; i < 55; i++) {
      getState().addRecentCommand(`cmd-${i}`);
    }
    expect(getState().recentCommands.length).toBeLessThanOrEqual(50);
  });
});


describe('Command history', () => {
  it('addCommandToHistory adds to session history', () => {
    getState().addCommandToHistory('sess-1', 'echo hello');
    expect(getState().commandHistory['sess-1']).toHaveLength(1);
    expect(getState().commandHistory['sess-1']![0]).toBe('echo hello');
  });

  it('caps at 100 entries per session', () => {
    for (let i = 0; i < 105; i++) {
      getState().addCommandToHistory('sess-1', `cmd-${i}`);
    }
    expect(getState().commandHistory['sess-1']!.length).toBeLessThanOrEqual(100);
  });

  it('prunes oldest session keys beyond 50', () => {
    for (let i = 0; i < 55; i++) {
      getState().addCommandToHistory(`session-${i}`, 'cmd');
    }
    expect(Object.keys(getState().commandHistory).length).toBeLessThanOrEqual(50);
  });
});


describe('Recent Connections', () => {
  const conn = (pod: string) => ({
    clusterContext: 'ctx',
    namespace: 'ns',
    pod,
    container: '',
  });

  it('addRecentConnection adds to the list', () => {
    getState().addRecentConnection(conn('pod-a') as never);
    expect(getState().recentConnections).toHaveLength(1);
  });

  it('deduplicates by key and caps at 20', () => {
    for (let i = 0; i < 25; i++) {
      getState().addRecentConnection(conn(`pod-${i}`) as never);
    }
    expect(getState().recentConnections.length).toBeLessThanOrEqual(20);
    // Re-add existing - should move to front, not create duplicate
    getState().addRecentConnection(conn('pod-24') as never);
    expect(getState().recentConnections.length).toBeLessThanOrEqual(20);
  });

  it('clearRecentConnections empties the list', () => {
    getState().addRecentConnection(conn('pod-x') as never);
    getState().clearRecentConnections();
    expect(getState().recentConnections).toHaveLength(0);
  });
});


describe('Appearance Setters', () => {
  it('setGlobalFontSize sets font size', () => {
    getState().setGlobalFontSize(16);
    expect(getState().globalFontSize).toBe(16);
  });

  it('setCopyOnSelect sets copy on select', () => {
    getState().setCopyOnSelect(true);
    expect(getState().copyOnSelect).toBe(true);
  });

  it('setScrollbackLines sets scrollback', () => {
    getState().setScrollbackLines(5000);
    expect(getState().scrollbackLines).toBe(5000);
  });

  it('setBellStyle sets bell style', () => {
    getState().setBellStyle('sound');
    expect(getState().bellStyle).toBe('sound');
  });

  it('setCursorStyle sets cursor style', () => {
    getState().setCursorStyle('underline');
    expect(getState().cursorStyle).toBe('underline');
  });

  it('setCursorBlink sets cursor blink', () => {
    getState().setCursorBlink(false);
    expect(getState().cursorBlink).toBe(false);
  });

  it('setSplitRatio sets ratio for a key', () => {
    getState().setSplitRatio('main', 0.4);
    expect(getState().splitRatios['main']).toBe(0.4);
  });

  it('setPanelHeight sets panel height', () => {
    getState().setPanelHeight(400);
    expect(getState().panelHeight).toBe(400);
  });

  it('setLayout sets the layout mode', () => {
    getState().setLayout('split' as never);
    expect(getState().layout).toBe('split');
  });
});


describe('Persistence', () => {
  const STORAGE_KEY = 'kubeglass-terminal-store';

  // What is typed in shells, passwords at prompts too, stays in memory.
  it('never saves the command history', () => {
    getState().addCommandToHistory('s1', 'S3cr3t-pw');
    expect(getState().commandHistory.s1).toEqual(['S3cr3t-pw']);
    expect(localStorage.getItem(STORAGE_KEY) ?? '').not.toContain('S3cr3t-pw');
  });

  it('rehydrate normalizes missing terminal collections', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          userCommands: null,
          recentCommands: null,
          commandHistory: null,
          recentConnections: null,
          profiles: null,
          isPanelOpen: true,
        },
        version: 1,
      }),
    );

    await useTerminalStore.persist.rehydrate();
    const state = getState();

    expect(state.userCommands).toEqual([]);
    expect(state.recentCommands).toEqual([]);
    expect(state.commandHistory).toEqual({});
    expect(state.recentConnections).toEqual([]);
    expect(state.profiles).toEqual([]);
    expect(state.isPanelOpen).toBe(true);
  });
});


describe('onRehydrateStorage', () => {
  const STORAGE_KEY = 'kubeglass-terminal-store';

  it('marks all sessions as disconnected on rehydrate', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          sessions: [
            { id: 's1', connected: true, disconnected: false, isRecording: true },
            { id: 's2', connected: true, disconnected: false, isRecording: false },
          ],
          activeSessionId: 's1',
          isPanelOpen: true,
        },
        version: 1,
      }),
    );
    await useTerminalStore.persist.rehydrate();
    const state = getState();
    for (const s of state.sessions) {
      expect(s.connected).toBe(false);
      expect(s.disconnected).toBe(true);
      expect(s.isRecording).toBe(false);
    }
  });

  it('handles empty sessions on rehydrate', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ state: { sessions: [] }, version: 1 }),
    );
    await useTerminalStore.persist.rehydrate();
    expect(getState().sessions).toEqual([]);
  });
});

//  Dock tabs: logs and YAML

describe('Dock tabs', () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: 'prod' } as never);
  });

  it('requestPodLogs opens a logs tab on the cluster the app shows, once', () => {
    getState().requestPodLogs('shop', 'web-1', 'app');
    getState().requestPodLogs('shop', 'web-1', 'app');
    const tabs = getState().sessions;
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).toMatchObject({ type: 'pod-logs', namespace: 'shop', pod: 'web-1', container: 'app', clusterContext: 'prod', label: 'web-1/app' });
    expect(getState().isPanelOpen).toBe(true);
    // Another container, or the same pod on another cluster, is another tab.
    getState().requestPodLogs('shop', 'web-1');
    useAppStore.setState({ currentContext: 'lab' } as never);
    getState().requestPodLogs('shop', 'web-1', 'app');
    expect(getState().sessions).toHaveLength(3);
  });

  it('requestPodLogs beside a shell puts the two side by side', () => {
    addTestSession({ id: 'other' });
    addTestSession({ id: 'shell', namespace: 'shop', pod: 'web-1' });
    getState().requestPodLogs('shop', 'web-1', undefined, { beside: 'shell' });
    const ids = getState().sessions.map((s) => s.id);
    expect(ids[0]).toBe('shell');
    expect(getState().sessions[1]!.type).toBe('pod-logs');
    expect(ids).toContain('other');
    expect(getState().layout).toBe('split-h');
  });

  it('openObjectTab opens a workload\'s logs or an object\'s YAML, and goes back to an open one', () => {
    const web = { kind: 'Deployment', plural: 'deployments', group: 'apps', namespace: 'shop', name: 'web' };
    getState().openObjectTab('yaml-edit', web);
    getState().openObjectTab('workload-logs', web);
    getState().openObjectTab('yaml-edit', { ...web });
    const tabs = getState().sessions;
    expect(tabs.map((s) => s.type)).toEqual(['yaml-edit', 'workload-logs']);
    expect(tabs[0]).toMatchObject({ label: 'Deployment web', object: web, namespace: 'shop' });
    expect(getState().activeSessionId).toBe(tabs[0]!.id);
  });

  it('opens a tab on the cluster it is asked for, without switching the app there', () => {
    const web = { kind: 'Deployment', plural: 'deployments', group: 'apps', namespace: 'shop', name: 'web' };
    getState().requestPodLogs('shop', 'web-1', undefined, { cluster: 'lab' });
    getState().openObjectTab('yaml-edit', web, { cluster: 'lab' });
    // The same object on the app's cluster is another tab.
    getState().openObjectTab('yaml-edit', web);
    getState().openObjectTab('yaml-edit', web, { cluster: 'lab' });
    expect(getState().sessions.map((s) => [s.type, s.clusterContext])).toEqual([['pod-logs', 'lab'], ['yaml-edit', 'lab'], ['yaml-edit', 'prod']]);
    expect(getState().sessions[0]!.clusterDisplayName).toBe('lab');
    expect(useAppStore.getState().currentContext).toBe('prod');
  });

  it('logs beside a shell on another cluster open on that cluster', () => {
    addTestSession({ id: 'shell', namespace: 'shop', pod: 'web-1', clusterContext: 'lab' });
    getState().requestPodLogs('shop', 'web-1', undefined, { beside: 'shell', cluster: 'lab' });
    expect(getState().sessions[1]).toMatchObject({ type: 'pod-logs', clusterContext: 'lab' });
  });

  it('broadcast takes in the shells only', () => {
    addTestSession({ id: 's1' });
    getState().requestPodLogs('shop', 'web-1');
    addTestSession({ id: 's2' });
    getState().setBroadcastMode(true);
    expect(getState().broadcastTargets).toEqual(['s1', 's2']);
  });
});

//  A pod Shell tab's own shells

describe('Inline sessions', () => {
  it("a page's own shell leaves the dock as it is, and isn't kept across reloads", () => {
    addTestSession({ id: 'tab' });
    getState().setPanelOpen(false);
    getState().addSession({ id: 'inline', label: 'web-1/app', namespace: 'shop', pod: 'web-1', container: 'app', inline: true });
    expect(getState().isPanelOpen).toBe(false);
    expect(getState().activeSessionId).toBe('tab');
    getState().setPanelOpen(true);
    getState().focusNextPane();
    expect(getState().focusedPaneId).toBe('tab');
    // Saved: the dock's tabs only.
    const saved = JSON.parse(localStorage.getItem('kubeglass-terminal-store') ?? '{}') as { state?: { sessions?: { id: string }[] } };
    expect(saved.state?.sessions?.map((s) => s.id)).toEqual(['tab']);
    // The last tab closes the dock, whatever pages have shells.
    getState().removeSession('tab');
    expect(getState().isPanelOpen).toBe(false);
    expect(getState().sessions.map((s) => s.id)).toEqual(['inline']);
    getState().setBroadcastMode(true);
    expect(getState().broadcastTargets).toEqual([]);
  });
});

describe('Command history', () => {
  it('is forgotten when the user signs out', () => {
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    getState().addCommandToHistory('s1', 'kubectl get pods');
    getState().addRecentCommand('kubectl get pods');
    signOut();
    expect(getState().commandHistory).toEqual({});
    expect(getState().recentCommands).toEqual([]);
    window.dispatchEvent(new Event('pagehide'));
  });
});

describe('Recordings', () => {
  // Past the limit entries were dropped while the tab still said it was recording.
  it('end at their entry limit, and tell the caller that wrote the last one', () => {
    addTestSession({ id: 'r1' });
    const id = getState().startRecording('r1', 80, 24);
    let ended = false;
    for (let i = 0; i < 2000; i++) ended = getState().addRecordingEntry(id, 'o', `line ${i}\n`);
    expect(ended).toBe(true);
    const rec = getState().recordings.find((r) => r.id === id)!;
    expect(rec.entries).toHaveLength(2000);
    expect(rec.endedAt).toBeDefined();
    expect(rec.full).toBe(true);
    expect(getState().sessions.find((s) => s.id === 'r1')?.isRecording).toBe(false);
    expect(getState().addRecordingEntry(id, 'o', 'more')).toBe(false);
  });
});
