// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setAuthSession } from "@/lib/auth";
import { useAppStore } from "@/stores/appStore";
import { useFleetStore } from "@/stores/fleetStore";
import { useTerminalStore } from "@/stores/terminalStore";

const mocks = vi.hoisted(() => ({ update: vi.fn(), reset: vi.fn(), setPrometheus: vi.fn() }));

const entry = (key: string, type: "string" | "bool", value: string | boolean, extra: object = {}) => ({
  key, label: key, description: `about ${key}`, category: "x", value, default: type === "bool" ? false : "", source: "default", type, editable: true, requires_restart: false, ...extra,
});

vi.mock("@/hooks/settings/useClusterServerSettings", () => ({
  useClusterServerSettings: () => ({ data: { clusters: { lab: { prometheus_url: "http://prom.lab:9090" } }, editable: true }, error: null }),
  useSetClusterPrometheus: () => ({ mutate: mocks.setPrometheus, isPending: false, error: null }),
}));

vi.mock("@/hooks/settings/useSettings", () => ({
  useSettings: () => ({
    data: { is_local: true, editable: true, settings: [entry("prometheus_url", "string", "http://prom:9090", { source: "override" }), entry("alert_slack_enabled", "bool", false), entry("log_level", "string", "info")] },
    isLoading: false, isError: false, error: null, refetch: vi.fn(),
  }),
  useUpdateSettings: () => ({ mutate: mocks.update, isPending: false }),
  useResetSetting: () => ({ mutate: mocks.reset, isPending: false }),
}));

import SettingsPage from "@/pages/SettingsPage";

const renderPage = (path = "/settings") => render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={[path]}><SettingsPage /></MemoryRouter></QueryClientProvider>);

afterEach(() => {
  useAppStore.setState({ currentContext: "", clusterMarks: {}, enhancedContrast: false, demoActive: false });
  mocks.update.mockReset();
  mocks.reset.mockReset();
  mocks.setPrometheus.mockReset();
});

describe("SettingsPage", () => {
  it("shows every section on one page", () => {
    useAppStore.setState({ currentContext: "lab" });
    renderPage();
    for (const name of ["Appearance", "Accessibility", "Notifications", "Clusters", "Data", "Colors", "Terminal", "Extensions", "AI clients", "Server", "About"]) {
      expect(screen.getByRole("heading", { name })).toBeInTheDocument();
    }
  });

  // There was no way to see how to add kubeglass mcp to a client without reading the docs.
  it("gives each AI client's setup of kubeglass mcp to copy, and says when it needs a token, without one in it", async () => {
    const copied = vi.fn((_text: string) => Promise.resolve());
    const before = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { value: { writeText: copied }, configurable: true });
    setAuthSession({ mode: "oidc", signedIn: true });
    renderPage();
    const section = screen.getByRole("region", { name: "AI clients" });
    expect(within(section).getByText("claude mcp add --scope user --transport stdio kubeglass -- kubeglass mcp")).toBeInTheDocument();
    expect(within(section).getByText("codex mcp add kubeglass -- kubeglass mcp")).toBeInTheDocument();
    expect(within(section).getByText(`code --add-mcp '{"name":"kubeglass","type":"stdio","command":"kubeglass","args":["mcp"]}'`)).toBeInTheDocument();
    // On this computer kubeglass mcp finds KubeGlass by itself: no --url. In oidc mode it needs a token, which isn't in the snippets.
    expect(section.textContent).not.toContain("--url");
    expect(section).toHaveTextContent(/needs a bearer token/);
    expect(section.textContent).not.toMatch(/--token [^,]/);
    fireEvent.click(within(section).getByRole("button", { name: "Copy the Codex setup" }));
    await waitFor(() => expect(copied).toHaveBeenCalledWith("codex mcp add kubeglass -- kubeglass mcp"));
    setAuthSession(null);
    if (before) Object.defineProperty(navigator, "clipboard", before);
    else Reflect.deleteProperty(navigator, "clipboard");
  });

  // Through a port-forward the page is on localhost, but kubeglass mcp would look for a KubeGlass on this computer and not find it.
  it("gives the AI clients this KubeGlass's address when it runs in a cluster", () => {
    const client = new QueryClient();
    client.setQueryData(["cluster-info"], { isInCluster: true });
    render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/settings"]}><SettingsPage /></MemoryRouter></QueryClientProvider>);
    const section = screen.getByRole("region", { name: "AI clients" });
    const url = `${window.location.protocol}//${window.location.host}`;
    expect(within(section).getByText(`codex mcp add kubeglass -- kubeglass mcp --url ${url}`)).toBeInTheDocument();
    expect(section).toHaveTextContent(`Without it, kubeglass mcp looks for a KubeGlass on the computer the client runs on.`);
  });

  // The demo's address has no KubeGlass behind it to point a client at.
  it("gives the AI clients no address in the demo", () => {
    useAppStore.setState({ demoActive: true });
    const client = new QueryClient();
    client.setQueryData(["cluster-info"], { isInCluster: true });
    render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/settings"]}><SettingsPage /></MemoryRouter></QueryClientProvider>);
    const section = screen.getByRole("region", { name: "AI clients" });
    expect(within(section).getByText("codex mcp add kubeglass -- kubeglass mcp")).toBeInTheDocument();
    expect(section.textContent).not.toContain("--url");
  });

  // The /mcp this KubeGlass serves on this computer had no setup to copy.
  it("offers the setups for MCP over HTTP when this KubeGlass serves it, kubeglass mcp first", () => {
    const client = new QueryClient();
    client.setQueryData(["cluster-info"], { isInCluster: false, mcpHttp: true });
    render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/settings"]}><SettingsPage /></MemoryRouter></QueryClientProvider>);
    const section = screen.getByRole("region", { name: "AI clients" });
    const url = `${window.location.protocol}//${window.location.host}/mcp`;
    const connection = within(section).getByRole("combobox", { name: "Connection" });
    expect(connection).toHaveValue("command");
    expect(within(section).getByText("codex mcp add kubeglass -- kubeglass mcp")).toBeInTheDocument();
    fireEvent.change(connection, { target: { value: "http" } });
    expect(within(section).getByText(`codex mcp add kubeglass --url ${url}`)).toBeInTheDocument();
    expect(within(section).getByText(`claude mcp add --scope user --transport http kubeglass ${url}`)).toBeInTheDocument();
    expect(section).toHaveTextContent(`This KubeGlass serves MCP at ${url} to programs on this computer`);
    expect(section.textContent).not.toContain("kubeglass mcp --url");
  });

  it("offers no HTTP connection when this KubeGlass doesn't serve it, or in the demo", () => {
    const client = new QueryClient();
    client.setQueryData(["cluster-info"], { isInCluster: false, mcpHttp: false, mcpHttpOff: "auth_mode" });
    const { unmount } = render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/settings"]}><SettingsPage /></MemoryRouter></QueryClientProvider>);
    expect(within(screen.getByRole("region", { name: "AI clients" })).queryByRole("combobox", { name: "Connection" })).toBeNull();
    unmount();
    useAppStore.setState({ demoActive: true });
    client.setQueryData(["cluster-info"], { isInCluster: false, mcpHttp: true });
    render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/settings"]}><SettingsPage /></MemoryRouter></QueryClientProvider>);
    expect(within(screen.getByRole("region", { name: "AI clients" })).queryByRole("combobox", { name: "Connection" })).toBeNull();
  });

  // Ask your agent starts the agent CLI picked here; it had no choice and no word on the MCP setup it needs.
  it("picks the agent Ask your agent starts, Claude Code at first, and keeps it", () => {
    renderPage();
    const section = screen.getByRole("region", { name: "AI clients" });
    const select = within(section).getByRole("combobox", { name: "Agent for Ask your agent" });
    expect(select).toHaveValue("claude");
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["Claude Code", "Codex", "Gemini CLI"]);
    expect(section).toHaveTextContent("the kubeglass MCP server set up in that agent");
    fireEvent.change(select, { target: { value: "codex" } });
    expect(useAppStore.getState().askAgent).toBe("codex");
    expect(JSON.parse(localStorage.getItem("kubeglass-store") ?? "{}").state).toMatchObject({ askAgent: "codex" });
    useAppStore.setState({ askAgent: "claude" });
  });

  it("sets the terminal's font, cursor and scrollback", () => {
    const initial = useTerminalStore.getState();
    renderPage();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "terminal" } });
    fireEvent.change(screen.getByRole("slider", { name: "Font size" }), { target: { value: "16" } });
    fireEvent.click(within(screen.getByRole("group", { name: "Cursor" })).getByRole("button", { name: "Bar" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Scrollback lines" })).getByRole("button", { name: "50K" }));
    const st = useTerminalStore.getState();
    expect([st.globalFontSize, st.cursorStyle, st.scrollbackLines]).toEqual([16, "bar", 50000]);
    useTerminalStore.setState(initial, true);
  });

  // The switch turned on without asking, and with the browser's default "not asked" no notification ever showed.
  describe("Notify when commands finish", () => {
    const initial = useTerminalStore.getState();
    afterEach(() => {
      vi.unstubAllGlobals();
      useTerminalStore.setState(initial, true);
    });
    const ask = (answer: NotificationPermission) => {
      const requestPermission = vi.fn(() => Promise.resolve(answer));
      vi.stubGlobal("Notification", { permission: "default", requestPermission });
      return requestPermission;
    };

    it("asks the browser when it is turned on, then takes the threshold", async () => {
      const requestPermission = ask("granted");
      renderPage();
      fireEvent.click(screen.getByRole("switch", { name: "Notify when commands finish" }));
      await waitFor(() => expect(useTerminalStore.getState().notifyOnCompletion).toBe(true));
      expect(requestPermission).toHaveBeenCalledTimes(1);
      const threshold = screen.getByRole("textbox", { name: "Notification threshold" });
      fireEvent.change(threshold, { target: { value: "30" } });
      expect(useTerminalStore.getState().notifyThresholdSeconds).toBe(30);
      // Firefox kept the letter and the field read as empty, so nothing was saved and nothing said so.
      fireEvent.change(threshold, { target: { value: "30x" } });
      expect(threshold).toHaveAccessibleDescription("“30x” isn't a threshold: type a whole number of seconds from 1 to 600.");
      // A status line, which a screen reader reads as it comes.
      expect(screen.getByText(/^“30x” isn't a threshold/)).toHaveAttribute("role", "status");
      expect(useTerminalStore.getState().notifyThresholdSeconds).toBe(30);
      // Full-width digits, as a Japanese input method types them.
      fireEvent.change(threshold, { target: { value: "４５" } });
      expect(useTerminalStore.getState().notifyThresholdSeconds).toBe(45);
    });

    it("stays off when the browser says no, and says where to allow them", async () => {
      ask("denied");
      renderPage();
      fireEvent.click(screen.getByRole("switch", { name: "Notify when commands finish" }));
      await waitFor(() => expect(screen.getByRole("switch", { name: "Notify when commands finish" })).toBeDisabled());
      expect(useTerminalStore.getState().notifyOnCompletion).toBe(false);
      expect(screen.getAllByText("Desktop notifications are blocked. Allow them in your browser settings.").length).toBeGreaterThan(0);
    });
  });

  it("filters rows by what they say", () => {
    renderPage();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "contrast" } });
    expect(screen.getByRole("switch", { name: "Higher contrast" })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Easier reading" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Theme" })).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "nothing like this" } });
    expect(screen.getByText("No matching settings")).toBeInTheDocument();
  });

  it("changes this browser's settings as they're clicked", () => {
    renderPage();
    fireEvent.click(screen.getByRole("switch", { name: "Higher contrast" }));
    expect(useAppStore.getState().enhancedContrast).toBe(true);
    fireEvent.click(within(screen.getByRole("group", { name: "Display density" })).getByRole("button", { name: "Comfortable" }));
    expect(useFleetStore.getState().densityMode).toBe("comfortable");
    useFleetStore.getState().setDensityMode("compact");
  });

  it("tells about problems in the namespace in view unless every namespace is turned on", () => {
    useAppStore.setState({ notifyAllNamespaces: false });
    renderPage();
    const toggle = screen.getByRole("switch", { name: "Problems in every namespace" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(useAppStore.getState().notifyAllNamespaces).toBe(true);
    useAppStore.setState({ notifyAllNamespaces: false });
  });

  it("marks the current cluster", () => {
    useAppStore.setState({ currentContext: "lab" });
    renderPage();
    fireEvent.click(screen.getByRole("switch", { name: "Read-only" }));
    expect(useAppStore.getState().clusterMarks.lab).toEqual({ readOnly: true });
  });

  it("names the cluster and sets its default namespace", () => {
    useAppStore.setState({ currentContext: "lab" });
    renderPage();
    const name = screen.getByRole("textbox", { name: "Name of lab" });
    fireEvent.change(name, { target: { value: "  Lab EU  " } });
    fireEvent.keyDown(name, { key: "Enter" });
    expect(useAppStore.getState().clusterMarks.lab).toEqual({ displayName: "Lab EU" });

    // With the namespaces to suggest it is a combobox.
    const ns = screen.getByRole("combobox", { name: "Default namespace of lab" });
    fireEvent.change(ns, { target: { value: "Not Valid" } });
    fireEvent.blur(ns);
    expect(ns).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("A namespace name has only lowercase letters, digits and hyphens, at most 63 characters, and starts and ends with a letter or digit.")).toBeInTheDocument();
    expect(useAppStore.getState().clusterMarks.lab?.defaultNamespace).toBeUndefined();
    fireEvent.change(ns, { target: { value: "shop" } });
    fireEvent.blur(ns);
    expect(useAppStore.getState().clusterMarks.lab).toEqual({ displayName: "Lab EU", defaultNamespace: "shop" });

    // Clearing the name gives the cluster back its own.
    fireEvent.change(name, { target: { value: "" } });
    fireEvent.blur(name);
    expect(useAppStore.getState().clusterMarks.lab).toEqual({ defaultNamespace: "shop" });
  });

  it("sets another cluster's settings when one is picked", () => {
    useAppStore.setState({ currentContext: "lab" });
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/settings?cluster=prod"]}><SettingsPage /></MemoryRouter></QueryClientProvider>);
    fireEvent.click(screen.getByRole("switch", { name: "Read-only" }));
    expect(useAppStore.getState().clusterMarks).toEqual({ prod: { readOnly: true } });
  });

  it("saves the cluster's own Prometheus URL, for everyone", () => {
    useAppStore.setState({ currentContext: "lab" });
    renderPage();
    const url = screen.getByRole("textbox", { name: "Prometheus URL of lab" });
    expect(url).toHaveValue("http://prom.lab:9090");
    fireEvent.change(url, { target: { value: "ftp://nope" } });
    fireEvent.blur(url);
    expect(mocks.setPrometheus).not.toHaveBeenCalled();
    expect(screen.getByText("An http or https URL.")).toBeInTheDocument();
    fireEvent.change(url, { target: { value: "https://prom.example.com" } });
    fireEvent.keyDown(url, { key: "Enter" });
    expect(mocks.setPrometheus).toHaveBeenCalledWith({ cluster: "lab", url: "https://prom.example.com" }, expect.anything());
  });

  it("saves server settings and resets an override", () => {
    renderPage();
    const url = screen.getByRole("textbox", { name: "Default Prometheus URL" });
    fireEvent.change(url, { target: { value: "http://other:9090" } });
    fireEvent.blur(url);
    expect(mocks.update).toHaveBeenCalledWith({ prometheus_url: "http://other:9090" });
    fireEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(mocks.reset).toHaveBeenCalledWith("prometheus_url");
  });

  // --local-shell asked for it, and the server kept it off because other computers can reach KubeGlass without signing in.
  it("says why the shell on this computer stayed off", () => {
    const client = new QueryClient();
    client.setQueryData(["cluster-info"], { localShellEnabled: false, localShellOff: "exposed" });
    render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/settings"]}><SettingsPage /></MemoryRouter></QueryClientProvider>);
    // --local-shell, KUBEGLASS_ENABLE_LOCAL_SHELL and enable_local_shell all ask for it.
    expect(screen.getByText(/^Off, though the shell on this computer was asked for\. KubeGlass listens on an address other computers can reach/)).toBeInTheDocument();
    expect(screen.queryByText(/^Start KubeGlass with --local-shell/)).not.toBeInTheDocument();
  });

  describe("a link to a section", () => {
    let resized: (() => void) | undefined;
    const original = globalThis.ResizeObserver;
    beforeEach(() => {
      globalThis.ResizeObserver = class {
        constructor(cb: () => void) { resized = cb; }
        observe() {}
        unobserve() {}
        disconnect() { resized = undefined; }
      } as unknown as typeof ResizeObserver;
    });
    afterEach(() => {
      globalThis.ResizeObserver = original;
      resized = undefined;
      vi.restoreAllMocks();
    });

    it("keeps the section at the top while the sections above it load", () => {
      const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
      renderPage("/settings?tab=integrations");
      const server = document.getElementById("settings-server");
      expect(scrolled.mock.contexts.at(-1)).toBe(server);
      scrolled.mockClear();
      resized?.();
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(scrolled.mock.contexts[0]).toBe(server);
    });

    it("takes the word the section's title uses too: ?tab=clusters is Clusters", () => {
      useAppStore.setState({ currentContext: "colima" });
      const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
      renderPage("/settings?tab=clusters");
      expect(scrolled.mock.contexts.at(-1)).toBe(document.getElementById("settings-cluster"));
    });

    // The extensions editor grows once it comes near, pushing the sections after it down: a pick landed short.
    it("keeps a section picked in the list at the top while the sections above it load", () => {
      const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
      renderPage("/settings");
      fireEvent.click(within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("button", { name: "About" }));
      const about = document.getElementById("settings-about");
      expect(scrolled.mock.contexts.at(-1)).toBe(about);
      scrolled.mockClear();
      resized?.();
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(scrolled.mock.contexts[0]).toBe(about);
      // A scroll of the person's own lets go.
      fireEvent.wheel(window);
      scrolled.mockClear();
      resized?.();
      expect(scrolled).not.toHaveBeenCalled();
    });

    // Turn off animations didn't stop this smooth scroll.
    it("jumps to a section at once with Turn off animations on", () => {
      document.documentElement.setAttribute("data-a11y-motion", "reduce");
      try {
        const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
        renderPage("/settings");
        fireEvent.click(screen.getByRole("navigation", { name: "Settings sections" }).querySelectorAll("button")[1]!);
        expect(scrolled).toHaveBeenLastCalledWith({ block: "start", behavior: "auto" });
      } finally {
        document.documentElement.removeAttribute("data-a11y-motion");
      }
    });

    it("lets go once the person scrolls", () => {
      const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
      renderPage("/settings?tab=extensions");
      fireEvent.wheel(window);
      scrolled.mockClear();
      resized?.();
      expect(scrolled).not.toHaveBeenCalled();
    });
  });
});
