// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api";
import { setAuthSession } from "@/lib/auth";
import { plainError } from "@/lib/plain-error";

describe("plainError", () => {
  it("says what a status means instead of \"API Error 504: Gateway Timeout\"", () => {
    const e = plainError(new ApiError(504, "Gateway Timeout", undefined));
    expect(e.cause).toBe("The cluster took too long to answer.");
    expect(e.detail).toBe("HTTP 504 Gateway Timeout");
    expect(e.unreachable).toBe(true);
  });

  describe("a 503", () => {
    // KubeGlass answers the API server's 503 with a 502 (internal/api formatResourceError).
    it("is the API server's only when KubeGlass says so", () => {
      const e = plainError(new ApiError(502, "Bad Gateway", { error: "api_unavailable", message: "Kubernetes API server is temporarily unavailable" }));
      expect(e.cause).toBe("The API server says it can't handle the request right now.");
      expect(e.detail).toBe("Kubernetes API server is temporarily unavailable (HTTP 502 Bad Gateway)");
      expect(e.unreachable).toBe(true);
    });

    it("from KubeGlass says why in its own words, not the API server's", () => {
      const own = (error: string, message: string) => plainError(new ApiError(503, "Service Unavailable", { error, message }));
      expect(own("request_timeout", "KubeGlass stopped waiting for the request after 30s")).toMatchObject({
        cause: "The request took too long, so KubeGlass stopped waiting for it.",
        detail: "KubeGlass stopped waiting for the request after 30s (HTTP 503 Service Unavailable)",
        unreachable: true,
      });
      expect(own("NO_CLIENT", "Kubernetes client not available")).toMatchObject({ cause: "KubeGlass has no connection to this cluster yet.", unreachable: true });
      // Something to set up: asking again won't help, and the cluster isn't unreachable.
      expect(own("metrics_unavailable", "No metrics source is available. Ensure metrics-server is installed or set KUBEGLASS_PROMETHEUS_URL.")).toMatchObject({
        cause: "KubeGlass has no metrics source for this cluster, such as metrics-server or Prometheus.",
        unreachable: false,
      });
      // Another of its own: its message says why.
      expect(own("prometheus_required", "The Metrics Explorer requires Prometheus.")).toMatchObject({ cause: "The server said: The Metrics Explorer requires Prometheus.", unreachable: false });
      expect(own("unavailable", "")).toMatchObject({ cause: "KubeGlass can't handle the request right now.", unreachable: true });
      expect(own("no_cluster", "KubeGlass is waiting for a Kubernetes cluster.").cause).toBe("KubeGlass is waiting for a cluster to connect to.");
    });

    it("without KubeGlass's error is the proxy's in front of it", () => {
      const e = plainError(new ApiError(503, "Service Unavailable", "<html><body>503 Service Temporarily Unavailable</body></html>"));
      expect(e.cause).toBe("The proxy or load balancer in front of KubeGlass says it can't handle the request right now.");
      expect(e.detail).toBe("HTTP 503 Service Unavailable");
      expect(e.unreachable).toBe(true);
    });
  });

  it("keeps the server's own words as the detail", () => {
    const e = plainError(new ApiError(403, "Forbidden", { error: "forbidden", message: "pods is forbidden: User \"dev\" cannot list resource \"pods\"" }));
    expect(e.cause).toBe("Your Kubernetes user isn't allowed to read this.");
    expect(e.detail).toBe("pods is forbidden: User \"dev\" cannot list resource \"pods\" (HTTP 403 Forbidden)");
    expect(e.unreachable).toBe(false);
  });

  it("puts Kubernetes' own reason in the detail when it says more", () => {
    const e = plainError(new ApiError(403, "Forbidden", { error: "forbidden", message: "your Kubernetes permissions do not allow access to pods \"x\"", detail: "pods \"x\" is forbidden: User \"dev\" cannot get resource \"pods\" in the namespace \"shop\"" }));
    expect(e.detail).toBe("pods \"x\" is forbidden: User \"dev\" cannot get resource \"pods\" in the namespace \"shop\" (HTTP 403 Forbidden)");
    const bad = plainError(new ApiError(400, "Bad Request", { error: "bad_request", message: "bad request for deployments \"web\"", detail: "json: cannot unmarshal string into Go struct field DeploymentSpec.spec.replicas of type int32" }));
    expect(bad.cause).toBe("The server said: bad request for deployments \"web\"");
    expect(bad.detail).toBe("json: cannot unmarshal string into Go struct field DeploymentSpec.spec.replicas of type int32 (HTTP 400 Bad Request)");
  });

  it("uses the server's message for errors without a plain meaning", () => {
    expect(plainError(new ApiError(500, "Internal Server Error", { error: "internal", message: "etcd leader changed" })).cause).toBe("The server said: etcd leader changed");
    expect(plainError(new ApiError(500, "Internal Server Error", undefined)).cause).toBe("The request failed with HTTP 500.");
  });

  it("knows setup mode, no answer at all, and time-outs", () => {
    expect(plainError(new ApiError(503, "", { error: "no_cluster", message: "KubeGlass is waiting for a Kubernetes cluster." })).cause).toBe("KubeGlass is waiting for a cluster to connect to.");
    expect(plainError(new TypeError("Failed to fetch"))).toMatchObject({ cause: "KubeGlass can't reach its server.", unreachable: true });
    expect(plainError(new DOMException("signal timed out", "TimeoutError")).cause).toBe("The cluster took too long to answer.");
    expect(plainError("odd").cause).toBe("odd");
  });

  it("says when a token is for another cluster, or a cluster isn't in the kubeconfig", () => {
    const token = new ApiError(403, "Forbidden", { error: "token_other_cluster", message: "the token you signed in with is for another cluster (a, not b)" });
    expect(plainError(token).cause).toBe("You signed in with a token for another cluster, and it only works there.");
    expect(plainError(new ApiError(404, "Not Found", { error: "context_not_found", message: "cluster \"x\" is not in the kubeconfig" })).cause).toBe("The kubeconfig has no cluster by that name.");
  });

  it("says the credentials failed, not the cluster, when the kubeconfig's credential plugin did", () => {
    const message = "KubeGlass couldn't get credentials for the cluster from the kubeconfig's credential plugin: exec: executable aws failed with exit code 255";
    const e = plainError(new ApiError(502, "Bad Gateway", { error: "credentials_failed", message }));
    expect(e.cause).toBe("The kubeconfig's credential plugin failed, so KubeGlass has no credentials for this cluster. If its login expired, sign in again with that tool.");
    expect(e.detail).toBe(`${message} (HTTP 502 Bad Gateway)`);
    expect(e.unreachable).toBe(true);
  });

  it("blames Act As, not the user's RBAC, when the server refuses the identity picked there", () => {
    const actAs = new ApiError(403, "Forbidden", { error: "act_as_forbidden", message: "not allowed to act as this identity: \"ops\"" });
    expect(plainError(actAs).cause).toBe("You may not act as the user or groups you picked in Act As on this cluster.");
  });

  describe("a 401 the sign-in check didn't claim", () => {
    afterEach(() => setAuthSession(null));
    const refused = () => plainError(new ApiError(401, "Unauthorized", { error: "unauthorized", message: "authentication required" })).cause;

    // "Your session ended. Sign in again." with nothing to sign in to.
    it("is the kubeconfig's credentials in local mode", () => {
      setAuthSession({ mode: "local", signedIn: false });
      expect(refused()).toBe("The cluster refused the kubeconfig's credentials. If they expired, renew them with the tool that made them (a cloud provider's login command, for example), then try again.");
    });

    it("is KubeGlass's own credentials when it signs people in, and a sign-in only for a pasted token", () => {
      setAuthSession({ mode: "oidc", signedIn: true });
      expect(refused()).toBe("The cluster refused the credentials KubeGlass uses for it. Whoever runs KubeGlass can check them.");
      setAuthSession({ mode: "token", signedIn: true });
      expect(refused()).toBe("Your session ended. Sign in again.");
    });
  });
});
