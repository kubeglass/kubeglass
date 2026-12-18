// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { mcpHttpSetups, mcpHttpUrl, mcpSetups, mcpUrl } from "../mcp-setup";

const at = (href: string) => new URL(href) as unknown as Location;

describe("mcpUrl", () => {
  it("is nothing for a page from this computer, where kubeglass mcp finds KubeGlass by itself", () => {
    for (const href of ["http://localhost:8090/", "http://127.0.0.1:8091/", "http://[::1]:8090/", "http://kg.localhost/"]) {
      expect(mcpUrl(at(href), "")).toBeUndefined();
    }
  });

  it("is the page's address, with the base path, for a KubeGlass elsewhere", () => {
    expect(mcpUrl(at("https://kubeglass.example.com/kubeglass/settings"), "/kubeglass")).toBe("https://kubeglass.example.com/kubeglass");
    expect(mcpUrl(at("http://10.0.0.5:8090/"), "")).toBe("http://10.0.0.5:8090");
  });

  it("is the page's address for a KubeGlass in a cluster, a port-forward on localhost too", () => {
    expect(mcpUrl(at("http://localhost:8080/"), "", true)).toBe("http://localhost:8080");
  });
});

describe("mcpSetups", () => {
  it("gives each client the command or JSON its docs give", () => {
    const by = Object.fromEntries(mcpSetups().map((s) => [s.id, s]));
    expect(by["claude-code"]?.text).toBe("claude mcp add --scope user --transport stdio kubeglass -- kubeglass mcp");
    expect(by.codex?.text).toBe("codex mcp add kubeglass -- kubeglass mcp");
    expect(by.vscode?.text).toBe(`code --add-mcp '{"name":"kubeglass","type":"stdio","command":"kubeglass","args":["mcp"]}'`);
    expect(JSON.parse(by.cursor!.text)).toEqual({ mcpServers: { kubeglass: { command: "kubeglass", args: ["mcp"] } } });
    expect(by.cursor?.file).toBe("~/.cursor/mcp.json");
    // cursor.com: "Cursor is now Grok Build"; it still reads ~/.cursor/mcp.json.
    expect(by.cursor?.client).toBe("Grok Build (Cursor)");
    expect(by.gemini?.file).toBe("~/.gemini/settings.json");
  });

  it("passes --url after mcp, so it reaches kubeglass mcp, not the client", () => {
    const url = "https://kubeglass.example.com/kubeglass";
    const by = Object.fromEntries(mcpSetups(url).map((s) => [s.id, s]));
    expect(by["claude-code"]?.text).toBe(`claude mcp add --scope user --transport stdio kubeglass -- kubeglass mcp --url ${url}`);
    expect(by.codex?.text).toBe(`codex mcp add kubeglass -- kubeglass mcp --url ${url}`);
    expect(JSON.parse(by.gemini!.text).mcpServers.kubeglass.args).toEqual(["mcp", "--url", url]);
    for (const s of mcpSetups(url)) expect(s.text).not.toMatch(/token/i);
  });
});

// The /mcp a KubeGlass on this computer serves had no setup to copy.
describe("mcpHttpSetups", () => {
  it("is /mcp under the base path, on the page's host", () => {
    expect(mcpHttpUrl(at("http://localhost:8090/settings"), "")).toBe("http://localhost:8090/mcp");
    expect(mcpHttpUrl(at("http://127.0.0.1:8091/kubeglass/settings"), "/kubeglass")).toBe("http://127.0.0.1:8091/kubeglass/mcp");
  });

  it("gives each client its HTTP setup as its docs give it, with no command to run and no token", () => {
    const url = "http://localhost:8090/mcp";
    const by = Object.fromEntries(mcpHttpSetups(url).map((s) => [s.id, s]));
    expect(by["claude-code"]?.text).toBe(`claude mcp add --scope user --transport http kubeglass ${url}`);
    expect(by.codex?.text).toBe(`codex mcp add kubeglass --url ${url}`);
    expect(by.vscode?.text).toBe(`code --add-mcp '{"name":"kubeglass","type":"http","url":"${url}"}'`);
    expect(JSON.parse(by.cursor!.text)).toEqual({ mcpServers: { kubeglass: { url } } });
    expect(JSON.parse(by.gemini!.text)).toEqual({ mcpServers: { kubeglass: { httpUrl: url } } });
    for (const s of mcpHttpSetups(url)) expect(s.text).not.toMatch(/token|kubeglass mcp/i);
  });
});
