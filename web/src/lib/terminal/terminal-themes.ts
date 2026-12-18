// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Terminal color themes for xterm.js - built-in dark/light plus community presets. */

/** Color configuration for an xterm.js terminal instance. */
export interface TerminalTheme {
  readonly background: string;
  readonly foreground: string;
  readonly cursor: string;
  readonly cursorAccent: string;
  readonly selectionBackground: string;
  readonly black: string;
  readonly red: string;
  readonly green: string;
  readonly yellow: string;
  readonly blue: string;
  readonly magenta: string;
  readonly cyan: string;
  readonly white: string;
  readonly brightBlack: string;
  readonly brightRed: string;
  readonly brightGreen: string;
  readonly brightYellow: string;
  readonly brightBlue: string;
  readonly brightMagenta: string;
  readonly brightCyan: string;
  readonly brightWhite: string;
}

/** Cyan-teal dark theme for xterm.js terminals - warm navy, not black. */
export const darkTheme: TerminalTheme = {
  background: "#131a2e",
  foreground: "#e2e8f0",
  cursor: "#06b6d4",
  cursorAccent: "#131a2e",
  selectionBackground: "rgba(6, 182, 212, 0.25)",
  black: "#1e293b",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#fbbf24",
  blue: "#60a5fa",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#e2e8f0",
  brightBlack: "#64748b",
  brightRed: "#fca5a5",
  brightGreen: "#86efac",
  brightYellow: "#fde68a",
  brightBlue: "#93c5fd",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#f8fafc",
};

/** Clean light theme for xterm.js terminals.
 *  ANSI colors use Tailwind -700/800 shades for WCAG AA contrast (≥ 4.5:1)
 *  against the light background. */
export const lightTheme: TerminalTheme = {
  background: "#f8f9fc",
  foreground: "#1e293b",
  cursor: "#0e7490",
  cursorAccent: "#f8f9fc",
  selectionBackground: "rgba(14, 116, 144, 0.15)",
  black: "#1e293b",
  red: "#b91c1c",
  green: "#047857",
  yellow: "#92400e",
  blue: "#1d4ed8",
  magenta: "#6d28d9",
  cyan: "#0e7490",
  white: "#f1f5f9",
  brightBlack: "#475569",
  brightRed: "#dc2626",
  brightGreen: "#047857",
  brightYellow: "#b45309",
  brightBlue: "#2563eb",
  brightMagenta: "#7c3aed",
  brightCyan: "#0e7490",
  brightWhite: "#f8fafc",
};

/** Dracula color scheme - popular purple-tinted dark theme. */
const draculaTheme: TerminalTheme = {
  background: "#282a36",
  foreground: "#f8f8f2",
  cursor: "#f8f8f2",
  cursorAccent: "#282a36",
  selectionBackground: "rgba(68, 71, 90, 0.5)",
  black: "#21222c",
  red: "#ff5555",
  green: "#50fa7b",
  yellow: "#f1fa8c",
  blue: "#bd93f9",
  magenta: "#ff79c6",
  cyan: "#8be9fd",
  white: "#f8f8f2",
  brightBlack: "#6272a4",
  brightRed: "#ff6e6e",
  brightGreen: "#69ff94",
  brightYellow: "#ffffa5",
  brightBlue: "#d6acff",
  brightMagenta: "#ff92df",
  brightCyan: "#a4ffff",
  brightWhite: "#ffffff",
};

/** Solarized Dark - Ethan Schoonover's precision color scheme. */
const solarizedDarkTheme: TerminalTheme = {
  background: "#002b36",
  foreground: "#839496",
  cursor: "#93a1a1",
  cursorAccent: "#002b36",
  selectionBackground: "rgba(7, 54, 66, 0.6)",
  black: "#073642",
  red: "#dc322f",
  green: "#859900",
  yellow: "#b58900",
  blue: "#268bd2",
  magenta: "#d33682",
  cyan: "#2aa198",
  white: "#eee8d5",
  brightBlack: "#586e75",
  brightRed: "#cb4b16",
  brightGreen: "#586e75",
  brightYellow: "#657b83",
  brightBlue: "#839496",
  brightMagenta: "#6c71c4",
  brightCyan: "#93a1a1",
  brightWhite: "#fdf6e3",
};

/** Nord - Arctic, north-bluish color palette. */
const nordTheme: TerminalTheme = {
  background: "#2e3440",
  foreground: "#d8dee9",
  cursor: "#d8dee9",
  cursorAccent: "#2e3440",
  selectionBackground: "rgba(67, 76, 94, 0.5)",
  black: "#3b4252",
  red: "#bf616a",
  green: "#a3be8c",
  yellow: "#ebcb8b",
  blue: "#81a1c1",
  magenta: "#b48ead",
  cyan: "#88c0d0",
  white: "#e5e9f0",
  brightBlack: "#4c566a",
  brightRed: "#bf616a",
  brightGreen: "#a3be8c",
  brightYellow: "#ebcb8b",
  brightBlue: "#81a1c1",
  brightMagenta: "#b48ead",
  brightCyan: "#8fbcbb",
  brightWhite: "#eceff4",
};

/** Gruvbox Dark - Retro groove color scheme with warm tones. */
const gruvboxDarkTheme: TerminalTheme = {
  background: "#282828",
  foreground: "#ebdbb2",
  cursor: "#ebdbb2",
  cursorAccent: "#282828",
  selectionBackground: "rgba(168, 153, 132, 0.3)",
  black: "#282828",
  red: "#cc241d",
  green: "#98971a",
  yellow: "#d79921",
  blue: "#458588",
  magenta: "#b16286",
  cyan: "#689d6a",
  white: "#a89984",
  brightBlack: "#928374",
  brightRed: "#fb4934",
  brightGreen: "#b8bb26",
  brightYellow: "#fabd2f",
  brightBlue: "#83a598",
  brightMagenta: "#d3869b",
  brightCyan: "#8ec07c",
  brightWhite: "#ebdbb2",
};

/** One Dark - Atom's iconic dark color scheme. */
const oneDarkTheme: TerminalTheme = {
  background: "#282c34",
  foreground: "#abb2bf",
  cursor: "#528bff",
  cursorAccent: "#282c34",
  selectionBackground: "rgba(62, 68, 81, 0.5)",
  black: "#282c34",
  red: "#e06c75",
  green: "#98c379",
  yellow: "#e5c07b",
  blue: "#61afef",
  magenta: "#c678dd",
  cyan: "#56b6c2",
  white: "#abb2bf",
  brightBlack: "#5c6370",
  brightRed: "#e06c75",
  brightGreen: "#98c379",
  brightYellow: "#e5c07b",
  brightBlue: "#61afef",
  brightMagenta: "#c678dd",
  brightCyan: "#56b6c2",
  brightWhite: "#ffffff",
};

/** Tokyo Night - A dark theme inspired by Tokyo city lights. */
const tokyoNightTheme: TerminalTheme = {
  background: "#1a1b26",
  foreground: "#a9b1d6",
  cursor: "#c0caf5",
  cursorAccent: "#1a1b26",
  selectionBackground: "rgba(45, 51, 89, 0.5)",
  black: "#15161e",
  red: "#f7768e",
  green: "#9ece6a",
  yellow: "#e0af68",
  blue: "#7aa2f7",
  magenta: "#bb9af7",
  cyan: "#7dcfff",
  white: "#a9b1d6",
  brightBlack: "#414868",
  brightRed: "#f7768e",
  brightGreen: "#9ece6a",
  brightYellow: "#e0af68",
  brightBlue: "#7aa2f7",
  brightMagenta: "#bb9af7",
  brightCyan: "#7dcfff",
  brightWhite: "#c0caf5",
};

/** Catppuccin Mocha - Soothing pastel theme with warm undertones. */
const catppuccinMochaTheme: TerminalTheme = {
  background: "#1e1e2e",
  foreground: "#cdd6f4",
  cursor: "#f5e0dc",
  cursorAccent: "#1e1e2e",
  selectionBackground: "rgba(88, 91, 112, 0.4)",
  black: "#45475a",
  red: "#f38ba8",
  green: "#a6e3a1",
  yellow: "#f9e2af",
  blue: "#89b4fa",
  magenta: "#f5c2e7",
  cyan: "#94e2d5",
  white: "#bac2de",
  brightBlack: "#585b70",
  brightRed: "#f38ba8",
  brightGreen: "#a6e3a1",
  brightYellow: "#f9e2af",
  brightBlue: "#89b4fa",
  brightMagenta: "#f5c2e7",
  brightCyan: "#94e2d5",
  brightWhite: "#a6adc8",
};

/**
 * All built-in themes keyed by their stable identifier.
 *
 * These IDs are persisted in the user's settings via `activeThemeId`
 * in the terminal store, so they must remain stable across releases.
 */
export const builtInThemes: Record<string, TerminalTheme> = {
  auto: darkTheme,  // placeholder - resolved dynamically to dark/light by consumers
  dark: darkTheme,
  light: lightTheme,
  dracula: draculaTheme,
  "solarized-dark": solarizedDarkTheme,
  nord: nordTheme,
  "gruvbox-dark": gruvboxDarkTheme,
  "one-dark": oneDarkTheme,
  "tokyo-night": tokyoNightTheme,
  "catppuccin-mocha": catppuccinMochaTheme,
};
