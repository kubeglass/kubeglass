// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * How each AI client adds `kubeglass mcp`, as its own docs give it:
 * Claude Code's `claude mcp add [options] <name> -- <command> [args...]`
 * (with --scope user: its default scope is the current project only),
 * Codex's `codex mcp add <name> -- <command>`, VS Code's
 * `code --add-mcp '{"name":…,"type":"stdio","command":…,"args":[…]}'`,
 * and the mcpServers JSON of Grok Build, which Cursor became
 * (~/.cursor/mcp.json, cursor.com: "Cursor is now Grok Build"), and Gemini
 * CLI (~/.gemini/settings.json). No token goes into any of them: one in a
 * shared config file or a shell's history would outlive the session.
 *
 * Over HTTP, to the /mcp a KubeGlass on this computer serves in local auth
 * mode: Claude Code's `claude mcp add --transport http <name> <url>`,
 * Codex's `codex mcp add <name> --url <url>`, VS Code's "type": "http"
 * with "url", "url" in Grok Build's mcp.json and "httpUrl" in Gemini CLI's
 * settings.json.
 */
import { shellWord } from "@/lib/extensions";

/** Grok Build's name in the list, with the name most people still know it by. */
const GROK_BUILD = "Grok Build (Cursor)";

export interface McpSetup {
  id: "claude-code" | "codex" | "vscode" | "cursor" | "gemini";
  /** The client's name. */
  client: string;
  /** A command to run in a terminal, or JSON for a file. */
  form: "command" | "json";
  /** Where the JSON goes. */
  file?: string;
  text: string;
}

/**
 * The address kubeglass mcp should ask, or undefined when this page comes
 * from a KubeGlass on this computer, which kubeglass mcp finds by itself
 * (whatever port it took). A KubeGlass in a cluster always needs its
 * address, a port-forward on localhost too. base is the path KubeGlass is
 * served under.
 */
export function mcpUrl(location: Pick<Location, "protocol" | "host" | "hostname">, base: string, inCluster = false): string | undefined {
  const host = location.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const loopback = host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
  return loopback && !inCluster ? undefined : `${location.protocol}//${location.host}${base}`;
}

/** kubeglass mcp's arguments: --url when it can't find this KubeGlass by itself. */
export function mcpArgs(url?: string): string[] {
  return url ? ["mcp", "--url", url] : ["mcp"];
}

/** Each client's setup for kubeglass mcp, with --url when url is given. */
export function mcpSetups(url?: string): McpSetup[] {
  const args = mcpArgs(url);
  const words = ["kubeglass", ...args].map(shellWord).join(" ");
  const server = { command: "kubeglass", args };
  const json = JSON.stringify({ mcpServers: { kubeglass: server } }, null, 2);
  return [
    { id: "claude-code", client: "Claude Code", form: "command", text: `claude mcp add --scope user --transport stdio kubeglass -- ${words}` },
    { id: "codex", client: "Codex", form: "command", text: `codex mcp add kubeglass -- ${words}` },
    { id: "vscode", client: "VS Code", form: "command", text: `code --add-mcp ${shellWord(JSON.stringify({ name: "kubeglass", type: "stdio", ...server }))}` },
    { id: "cursor", client: GROK_BUILD, form: "json", file: "~/.cursor/mcp.json", text: json },
    { id: "gemini", client: "Gemini CLI", form: "json", file: "~/.gemini/settings.json", text: json },
  ];
}

/**
 * The address of the MCP server this page's KubeGlass serves over HTTP:
 * /mcp under its base path, on the host the page came from, which is on
 * this computer whenever that server is on (cluster/info's mcpHttp).
 */
export function mcpHttpUrl(location: Pick<Location, "protocol" | "host">, base: string): string {
  return `${location.protocol}//${location.host}${base}/mcp`;
}

/** Each client's setup for MCP over HTTP at url. */
export function mcpHttpSetups(url: string): McpSetup[] {
  const word = shellWord(url);
  return [
    { id: "claude-code", client: "Claude Code", form: "command", text: `claude mcp add --scope user --transport http kubeglass ${word}` },
    { id: "codex", client: "Codex", form: "command", text: `codex mcp add kubeglass --url ${word}` },
    { id: "vscode", client: "VS Code", form: "command", text: `code --add-mcp ${shellWord(JSON.stringify({ name: "kubeglass", type: "http", url }))}` },
    { id: "cursor", client: GROK_BUILD, form: "json", file: "~/.cursor/mcp.json", text: JSON.stringify({ mcpServers: { kubeglass: { url } } }, null, 2) },
    { id: "gemini", client: "Gemini CLI", form: "json", file: "~/.gemini/settings.json", text: JSON.stringify({ mcpServers: { kubeglass: { httpUrl: url } } }, null, 2) },
  ];
}
