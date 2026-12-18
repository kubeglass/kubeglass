// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it, vi } from "vitest";


const mockGet = vi.fn();
const mockPost = vi.fn();

vi.mock("@/lib/api", () => ({
  addActAsParams: (p: URLSearchParams) => p,
  apiClient: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

import type { ConnectedCluster, ConnectMethod, ConnectResult } from "@/types/connect";

import { useConnectStore } from "../connectStore";


const tokenMethod: ConnectMethod = {
  id: "token",
  name: "Bearer Token",
  description: "Connect using a bearer token",
  icon: "key",
  fields: [],
};

const ssoMethod: ConnectMethod = {
  id: "sso",
  name: "SSO / OIDC",
  description: "Connect using SSO",
  icon: "shield",
  fields: [],
};

const kubeconfigMethod: ConnectMethod = {
  id: "kubeconfig",
  name: "Kubeconfig",
  description: "Connect using kubeconfig",
  icon: "file",
  fields: [],
};

const serviceaccountMethod: ConnectMethod = {
  id: "serviceaccount",
  name: "Service account",
  description: "Connect using a service account",
  icon: "user",
  fields: [],
};

const bulkMethod: ConnectMethod = {
  id: "bulk",
  name: "Bulk Import",
  description: "Connect multiple clusters at once",
  icon: "layers",
  fields: [],
};

const directoryMethod: ConnectMethod = {
  id: "directory",
  name: "Directory",
  description: "Scan a directory for kubeconfigs",
  icon: "folder",
  fields: [],
};

const multikubeconfigMethod: ConnectMethod = {
  id: "multikubeconfig",
  name: "Multiple Kubeconfigs",
  description: "Connect with multiple kubeconfigs",
  icon: "files",
  fields: [],
};

const bootstrapMethod: ConnectMethod = {
  id: "bootstrap",
  name: "Bootstrap",
  description: "Bootstrap cluster connections",
  icon: "zap",
  fields: [],
};

const unknownMethod: ConnectMethod = {
  id: "nonexistent",
  name: "Unknown",
  description: "Does not exist",
  icon: "x",
  fields: [],
};

const cluster: ConnectedCluster = {
  name: "prod",
  displayName: "prod",
  server: "https://k8s.example.com",
  status: "connected",
};

const connectResult: ConnectResult = {
  clusters: [cluster],
  message: "Connected 1 cluster",
};


function resetStore() {
  useConnectStore.setState(useConnectStore.getInitialState(), true);
}

beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
  vi.useRealTimers();
});

// Initial state
describe("initial state", () => {
  it("starts on the method step", () => {
    expect(useConnectStore.getState().step).toBe("method");
  });

  it("has no methods", () => {
    expect(useConnectStore.getState().methods).toEqual([]);
  });

  it("has no error or loading", () => {
    const { loading, error } = useConnectStore.getState();
    expect(loading).toBe(false);
    expect(error).toBeNull();
  });
});

// fetchMethods
describe("fetchMethods", () => {
  it("populates methods from API response", async () => {
    mockGet.mockResolvedValueOnce({ data: [tokenMethod, ssoMethod] });
    await useConnectStore.getState().fetchMethods();
    expect(useConnectStore.getState().methods).toEqual([tokenMethod, ssoMethod]);
    expect(useConnectStore.getState().loading).toBe(false);
  });

  it("sets error on failure", async () => {
    mockGet.mockRejectedValueOnce(new Error("Network down"));
    await useConnectStore.getState().fetchMethods();
    expect(useConnectStore.getState().error).toBe("Network down");
    expect(useConnectStore.getState().loading).toBe(false);
  });

  it("defaults to empty array when data is null", async () => {
    mockGet.mockResolvedValueOnce({ data: null });
    await useConnectStore.getState().fetchMethods();
    expect(useConnectStore.getState().methods).toEqual([]);
  });
});

// selectMethod
describe("selectMethod", () => {
  it("transitions to form step", () => {
    useConnectStore.getState().selectMethod(tokenMethod);
    const state = useConnectStore.getState();
    expect(state.step).toBe("form");
    expect(state.selectedMethod).toEqual(tokenMethod);
    expect(state.formValues).toEqual({});
    expect(state.error).toBeNull();
  });

  it("resets form values when switching methods", () => {
    useConnectStore.getState().selectMethod(tokenMethod);
    useConnectStore.getState().setFormValue("server", "https://k8s.example.com");
    useConnectStore.getState().selectMethod(ssoMethod);
    expect(useConnectStore.getState().formValues).toEqual({});
  });
});

// setFormValue
describe("setFormValue", () => {
  it("sets a single form field", () => {
    useConnectStore.getState().setFormValue("server", "https://k8s.example.com");
    expect(useConnectStore.getState().formValues.server).toBe("https://k8s.example.com");
  });

  it("preserves other form fields", () => {
    useConnectStore.getState().setFormValue("server", "https://k8s.example.com");
    useConnectStore.getState().setFormValue("token", "abc");
    const { formValues } = useConnectStore.getState();
    expect(formValues.server).toBe("https://k8s.example.com");
    expect(formValues.token).toBe("abc");
  });

  it("overwrites existing field value", () => {
    useConnectStore.getState().setFormValue("server", "old");
    useConnectStore.getState().setFormValue("server", "new");
    expect(useConnectStore.getState().formValues.server).toBe("new");
  });
});

// submitConnect - token method
describe("submitConnect (token)", () => {
  it("calls the token endpoint and transitions to result", async () => {
    mockPost.mockResolvedValueOnce({ data: connectResult });

    useConnectStore.getState().selectMethod(tokenMethod);
    useConnectStore.getState().setFormValue("server", "https://k8s.example.com");
    useConnectStore.getState().setFormValue("token", "my-token");
    useConnectStore.getState().setFormValue("name", "prod");
    useConnectStore.getState().setFormValue("namespace", "shop");
    useConnectStore.getState().setFormValue("skipTLSVerify", "true");

    await useConnectStore.getState().submitConnect();

    // The field names the server's TokenConnectRequest reads.
    expect(mockPost).toHaveBeenCalledWith("/api/v1/connect/token", {
      server: "https://k8s.example.com",
      token: "my-token",
      name: "prod",
      namespace: "shop",
      skipTLSVerify: true,
      caCert: "",
    });

    const state = useConnectStore.getState();
    expect(state.step).toBe("result");
    expect(state.lastResult).toEqual(connectResult);
    expect(state.loading).toBe(false);
  });

  it("sets error on API failure", async () => {
    mockPost.mockRejectedValueOnce(new Error("Invalid token"));

    useConnectStore.getState().selectMethod(tokenMethod);
    await useConnectStore.getState().submitConnect();

    expect(useConnectStore.getState().error).toBe("Invalid token");
    expect(useConnectStore.getState().loading).toBe(false);
  });

  it("does nothing if no method is selected", async () => {
    await useConnectStore.getState().submitConnect();
    expect(mockPost).not.toHaveBeenCalled();
  });
});

// submitConnect - SSO method
describe("submitConnect (SSO)", () => {
  it("transitions to sso-auth step with authURL", async () => {
    mockPost.mockResolvedValueOnce({
      data: { authURL: "https://idp.example.com/auth", state: "csrf-token-123", message: "ok" },
    });

    useConnectStore.getState().selectMethod(ssoMethod);
    useConnectStore.getState().setFormValue("issuerURL", "https://idp.example.com");
    useConnectStore.getState().setFormValue("clientID", "my-app");

    await useConnectStore.getState().submitConnect();

    const state = useConnectStore.getState();
    expect(state.step).toBe("sso-auth");
    expect(state.ssoAuthURL).toBe("https://idp.example.com/auth");
    expect(state.ssoState).toBe("csrf-token-123");
    expect(state.loading).toBe(false);
  });
});

// completeSSOConnect
describe("completeSSOConnect", () => {
  it("completes the SSO flow with an auth code", async () => {
    // Set up SSO state
    useConnectStore.setState({ ssoState: "csrf-123", step: "sso-auth" });
    mockPost.mockResolvedValueOnce({ data: connectResult });

    await useConnectStore.getState().completeSSOConnect("auth-code-456");

    // The server checks every cluster, as long as the route lets it.
    expect(mockPost).toHaveBeenCalledWith("/api/v1/connect/sso/callback", {
      code: "auth-code-456",
      state: "csrf-123",
    }, { timeoutMs: 60_000 });

    const state = useConnectStore.getState();
    expect(state.step).toBe("result");
    expect(state.lastResult).toEqual(connectResult);
    expect(state.ssoAuthURL).toBeNull();
    expect(state.ssoState).toBeNull();
  });

  it("sets error when no ssoState is present", async () => {
    await useConnectStore.getState().completeSSOConnect("code");
    expect(useConnectStore.getState().error).toBe("No SSO sign-in in progress.");
    expect(mockPost).not.toHaveBeenCalled();
  });
});

// resetWizard
describe("resetWizard", () => {
  it("restores default wizard state", () => {
    useConnectStore.setState({
      step: "result",
      selectedMethod: tokenMethod,
      formValues: { server: "x" },
      lastResult: connectResult,
      ssoAuthURL: "https://idp.example.com/auth",
      ssoState: "abc",
      error: "stale error",
    });

    useConnectStore.getState().resetWizard();

    const state = useConnectStore.getState();
    expect(state.step).toBe("method");
    expect(state.selectedMethod).toBeNull();
    expect(state.formValues).toEqual({});
    expect(state.lastResult).toBeNull();
    expect(state.ssoAuthURL).toBeNull();
    expect(state.ssoState).toBeNull();
    expect(state.error).toBeNull();
  });
});

// goBack
describe("goBack", () => {
  it("form -> method", () => {
    useConnectStore.setState({ step: "form" });
    useConnectStore.getState().goBack();
    expect(useConnectStore.getState().step).toBe("method");
  });

  it("sso-auth -> form (clears SSO state)", () => {
    useConnectStore.setState({
      step: "sso-auth",
      ssoAuthURL: "https://idp.example.com",
      ssoState: "abc",
      ssoPolling: true,
    });
    useConnectStore.getState().goBack();
    const state = useConnectStore.getState();
    expect(state.step).toBe("form");
    expect(state.ssoAuthURL).toBeNull();
    expect(state.ssoState).toBeNull();
    expect(state.ssoPolling).toBe(false);
  });

  it("result -> method (clears form)", () => {
    useConnectStore.setState({
      step: "result",
      selectedMethod: tokenMethod,
      formValues: { server: "x" },
    });
    useConnectStore.getState().goBack();
    const state = useConnectStore.getState();
    expect(state.step).toBe("method");
    expect(state.selectedMethod).toBeNull();
    expect(state.formValues).toEqual({});
  });

  it("stays on method step if already there", () => {
    useConnectStore.getState().goBack();
    expect(useConnectStore.getState().step).toBe("method");
  });
});

// submitConnect - kubeconfig method
describe("submitConnect (kubeconfig)", () => {
  it("calls the kubeconfig endpoint", async () => {
    mockPost.mockResolvedValueOnce({ data: connectResult });

    useConnectStore.getState().selectMethod(kubeconfigMethod);
    useConnectStore.getState().setFormValue("kubeconfig", "apiVersion: v1\nkind: Config...");
    await useConnectStore.getState().submitConnect();

    expect(mockPost).toHaveBeenCalledWith("/api/v1/connect/kubeconfig", expect.objectContaining({
      kubeconfig: "apiVersion: v1\nkind: Config...",
      merge: true,
    }), { timeoutMs: 60_000 });
    expect(useConnectStore.getState().step).toBe("result");
  });
});

// submitConnect - serviceaccount method
describe("submitConnect (serviceaccount)", () => {
  it("calls the serviceaccount endpoint", async () => {
    mockPost.mockResolvedValueOnce({ data: connectResult });

    useConnectStore.getState().selectMethod(serviceaccountMethod);
    useConnectStore.getState().setFormValue("name", "kubeglass");
    useConnectStore.getState().setFormValue("namespace", "default");
    await useConnectStore.getState().submitConnect();

    expect(mockPost).toHaveBeenCalledWith("/api/v1/connect/serviceaccount", expect.objectContaining({
      name: "kubeglass",
      namespace: "default",
    }));
    expect(useConnectStore.getState().step).toBe("result");
  });
});

// submitConnect - bulk method
describe("submitConnect (bulk)", () => {
  it("calls the bulk endpoint", async () => {
    mockPost.mockResolvedValueOnce({ data: connectResult });

    useConnectStore.getState().selectMethod(bulkMethod);
    useConnectStore.getState().setFormValue("clusterList", "https://k8s.io token1 cluster1");
    await useConnectStore.getState().submitConnect();

    // As long as the server lets the route run (api.RouteTimeouts), and a little more.
    expect(mockPost).toHaveBeenCalledWith("/api/v1/connect/bulk", expect.objectContaining({
      clusterList: "https://k8s.io token1 cluster1",
    }), { timeoutMs: 60_000 });
    expect(useConnectStore.getState().step).toBe("result");
  });
});

// submitConnect - directory method
describe("submitConnect (directory)", () => {
  it("calls the directory endpoint", async () => {
    mockPost.mockResolvedValueOnce({ data: connectResult });

    useConnectStore.getState().selectMethod(directoryMethod);
    useConnectStore.getState().setFormValue("path", "/home/user/.kube");
    useConnectStore.getState().setFormValue("recursive", "true");
    await useConnectStore.getState().submitConnect();

    expect(mockPost).toHaveBeenCalledWith("/api/v1/connect/directory", expect.objectContaining({
      path: "/home/user/.kube",
      recursive: true,
    }), { timeoutMs: 60_000 });
    expect(useConnectStore.getState().step).toBe("result");
  });
});

// submitConnect - multikubeconfig method
describe("submitConnect (multikubeconfig)", () => {
  it("calls the multi-kubeconfig endpoint", async () => {
    mockPost.mockResolvedValueOnce({ data: connectResult });

    useConnectStore.getState().selectMethod(multikubeconfigMethod);
    useConnectStore.getState().setFormValue("kubeconfigs", "config1\n---\nconfig2");
    await useConnectStore.getState().submitConnect();

    expect(mockPost).toHaveBeenCalledWith("/api/v1/connect/multi-kubeconfig", expect.objectContaining({
      kubeconfigs: ["config1", "config2"],
    }), { timeoutMs: 60_000 });
    expect(useConnectStore.getState().step).toBe("result");
  });
});

// submitConnect - bootstrap method
describe("submitConnect (bootstrap)", () => {
  it("calls the bootstrap endpoint", async () => {
    mockPost.mockResolvedValueOnce({ data: connectResult });

    useConnectStore.getState().selectMethod(bootstrapMethod);
    useConnectStore.getState().setFormValue("clusterList", "https://k8s.io token1");
    useConnectStore.getState().setFormValue("clusterRole", "admin");
    await useConnectStore.getState().submitConnect();

    expect(mockPost).toHaveBeenCalledWith("/api/v1/connect/bootstrap", expect.objectContaining({
      clusterList: "https://k8s.io token1",
      clusterRole: "admin",
    }), { timeoutMs: 60_000 });
    expect(useConnectStore.getState().step).toBe("result");
  });
});

// submitConnect - unknown method (default branch)
describe("submitConnect (unknown method)", () => {
  it("throws for unknown method ID", async () => {
    useConnectStore.getState().selectMethod(unknownMethod);
    await useConnectStore.getState().submitConnect();
    expect(useConnectStore.getState().error).toContain("Unknown connect method");
  });
});

// startSSOPolling
describe("startSSOPolling", () => {
  it("no-ops when ssoState is null", () => {
    useConnectStore.setState({ ssoState: null });
    useConnectStore.getState().startSSOPolling();
    expect(useConnectStore.getState().ssoPolling).toBe(false);
  });

  it("sets ssoPolling to true and starts polling", async () => {
    vi.useFakeTimers();
    useConnectStore.setState({
      ssoState: "state-123",
      step: "sso-auth",
      ssoPolling: false,
    });

    // First poll - pending status
    mockGet.mockResolvedValueOnce({ data: { status: "pending" } });
    useConnectStore.getState().startSSOPolling();
    expect(useConnectStore.getState().ssoPolling).toBe(true);

    // Drain the first poll
    await vi.advanceTimersByTimeAsync(100);
    expect(mockGet).toHaveBeenCalledTimes(1);

    vi.useRealTimers();
  });

  it("completes flow when server returns ready + code", async () => {
    vi.useFakeTimers();
    useConnectStore.setState({
      ssoState: "state-ready",
      step: "sso-auth",
      ssoPolling: false,
    });

    // First poll returns ready
    mockGet.mockResolvedValueOnce({ data: { status: "ready", code: "auth-code-xyz" } });
    // completeSSOConnect will POST
    mockPost.mockResolvedValueOnce({ data: connectResult });

    useConnectStore.getState().startSSOPolling();
    await vi.advanceTimersByTimeAsync(100);

    // Should have completed the SSO flow
    expect(useConnectStore.getState().step).toBe("result");
    vi.useRealTimers();
  });

  it("stops polling when server returns unknown status", async () => {
    vi.useFakeTimers();
    useConnectStore.setState({
      ssoState: "state-unknown",
      step: "sso-auth",
      ssoPolling: false,
    });

    mockGet.mockResolvedValueOnce({ data: { status: "unknown" } });
    useConnectStore.getState().startSSOPolling();
    await vi.advanceTimersByTimeAsync(100);

    expect(useConnectStore.getState().ssoPolling).toBe(false);
    expect(useConnectStore.getState().error).toContain("expired");
    vi.useRealTimers();
  });

  it("times out after 60 polls", async () => {
    vi.useFakeTimers();
    useConnectStore.setState({
      ssoState: "state-timeout",
      step: "sso-auth",
      ssoPolling: false,
    });

    // All polls return pending
    mockGet.mockResolvedValue({ data: { status: "pending" } });
    useConnectStore.getState().startSSOPolling();

    // Run through all 60 polls (2s interval)
    for (let i = 0; i < 65; i++) {
      await vi.advanceTimersByTimeAsync(2100);
    }

    expect(useConnectStore.getState().ssoPolling).toBe(false);
    expect(useConnectStore.getState().error).toContain("timed out");
    vi.useRealTimers();
  });

  it("retries on network error", async () => {
    vi.useFakeTimers();
    useConnectStore.setState({
      ssoState: "state-retry",
      step: "sso-auth",
      ssoPolling: false,
    });

    // First poll - network error
    mockGet.mockRejectedValueOnce(new Error("Network failure"));
    // Second poll - success
    mockGet.mockResolvedValueOnce({ data: { status: "ready", code: "retry-code" } });
    // completeSSOConnect will POST
    mockPost.mockResolvedValueOnce({ data: connectResult });

    useConnectStore.getState().startSSOPolling();
    
    // Drain first poll (error)
    await vi.advanceTimersByTimeAsync(100);
    // Wait for retry timer (3s for error)
    await vi.advanceTimersByTimeAsync(3100);

    expect(useConnectStore.getState().step).toBe("result");
    vi.useRealTimers();
  });
});

// stopSSOPolling
describe("stopSSOPolling", () => {
  it("sets ssoPolling to false", () => {
    useConnectStore.setState({ ssoPolling: true });
    useConnectStore.getState().stopSSOPolling();
    expect(useConnectStore.getState().ssoPolling).toBe(false);
  });
});

// completeSSOConnect - error path
describe("completeSSOConnect error paths", () => {
  it("sets error when API call fails", async () => {
    useConnectStore.setState({ ssoState: "state-err", ssoPolling: false });
    mockPost.mockRejectedValueOnce(new Error("SSO API failed"));

    await useConnectStore.getState().completeSSOConnect("bad-code");
    expect(useConnectStore.getState().error).toBe("SSO API failed");
    expect(useConnectStore.getState().loading).toBe(false);
  });

  it("sets error when response has no data", async () => {
    useConnectStore.setState({ ssoState: "state-nodata", ssoPolling: false });
    mockPost.mockResolvedValueOnce({ data: null });

    await useConnectStore.getState().completeSSOConnect("code");
    expect(useConnectStore.getState().error).toBeTruthy();
    expect(useConnectStore.getState().loading).toBe(false);
  });

  it("sets generic error for non-Error rejections", async () => {
    useConnectStore.setState({ ssoState: "state-nonErr", ssoPolling: false });
    mockPost.mockRejectedValueOnce("string error");

    await useConnectStore.getState().completeSSOConnect("code");
    expect(useConnectStore.getState().error).toBe("Couldn't connect with SSO");
  });
});
