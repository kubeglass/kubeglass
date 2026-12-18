// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Zustand store for adding a cluster: the server's connect methods, the form
 * for the chosen one, the SSO sign-in and the result. The clusters themselves
 * are listed under Clusters › All clusters.
 */
import { create } from "zustand";

import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import { routeTimeoutMs } from "@/lib/route-timeouts";
import { devtoolsInDev } from "@/lib/store-middleware";
import type { ConnectMethod, ConnectResult, ConnectStep } from "@/types/connect";
import type { APIEnvelope } from "@/types/core";

interface ConnectState {
  /** Available connection methods from the backend. */
  methods: ConnectMethod[];


  /** Current wizard step. */
  step: ConnectStep;
  /** Currently selected connection method. */
  selectedMethod: ConnectMethod | null;
  /** Form field values keyed by field name. */
  formValues: Record<string, string>;
  /** Last connect result (shown in result step). */
  lastResult: ConnectResult | null;


  /** SSO auth URL returned by init (shown in sso-auth step). */
  ssoAuthURL: string | null;
  /** SSO state parameter for the current flow. */
  ssoState: string | null;
  /** Whether we're polling for the SSO callback. */
  ssoPolling: boolean;


  /** Whether a connect/fetch operation is in progress. */
  loading: boolean;
  /** Last error message (cleared on next operation). */
  error: string | null;


  /** Fetch available connect methods from the backend. */
  fetchMethods: () => Promise<void>;
  /** Select a connect method and advance to the form step. */
  selectMethod: (method: ConnectMethod) => void;
  /** Update a single form field value. */
  setFormValue: (field: string, value: string) => void;
  /** Submit the connect form for the selected method. */
  submitConnect: () => Promise<void>;
  /** Complete the SSO flow once we have the auth code. */
  completeSSOConnect: (code: string) => Promise<void>;
  /** Start polling for SSO callback status. */
  startSSOPolling: () => void;
  /** Stop polling for SSO callback status. */
  stopSSOPolling: () => void;
  /** Reset the wizard back to method selection. */
  resetWizard: () => void;
  /** Go back one step. */
  goBack: () => void;
}


/** Module-level timer ID so stopSSOPolling can cancel an in-flight poll delay. */
let _ssoPollTimer: number | null = null;

export const useConnectStore = create<ConnectState>()(
  devtoolsInDev(
    (set, get) => ({
      // Initial state
      methods: [],
      step: "method",
      selectedMethod: null,
      formValues: {},
      lastResult: null,
      ssoAuthURL: null,
      ssoState: null,
      ssoPolling: false,
      loading: false,
      error: null,

      fetchMethods: async () => {
        set({ loading: true, error: null });
        try {
          const res = await apiClient.get<APIEnvelope<ConnectMethod[]>>(
            "/api/v1/connect/methods",
          );
          set({ methods: res?.data ?? [], loading: false });
        } catch (err) {
          set({
            error: err instanceof Error ? err.message : t("connect.loadMethodsFailed"),
            loading: false,
          });
        }
      },

      selectMethod: (method: ConnectMethod) => {
        set({
          selectedMethod: method,
          step: "form",
          formValues: {},
          error: null,
        });
      },

      setFormValue: (field: string, value: string) => {
        set((state) => ({
          formValues: { ...state.formValues, [field]: value },
        }));
      },

      submitConnect: async () => {
        const { selectedMethod, formValues } = get();
        if (!selectedMethod) return;

        set({ loading: true, error: null });

        try {
          let result: ConnectResult;

          switch (selectedMethod.id) {
            case "token": {
              const res = await apiClient.post<APIEnvelope<ConnectResult>>(
                "/api/v1/connect/token",
                {
                  server: formValues.server ?? "",
                  token: formValues.token ?? "",
                  name: formValues.name ?? "",
                  namespace: formValues.namespace ?? "",
                  skipTLSVerify: formValues.skipTLSVerify === "true",
                  caCert: formValues.caCert ?? "",
                },
              );
              if (!res?.data) throw new Error(t("connect.noResponse"));
              result = res.data;
              break;
            }

            case "kubeconfig": {
              const res = await apiClient.post<APIEnvelope<ConnectResult>>(
                "/api/v1/connect/kubeconfig",
                {
                  kubeconfig: formValues.kubeconfig ?? "",
                  merge: true,
                },
                // Each context is checked; those that can't be in time are added unchecked.
                { timeoutMs: routeTimeoutMs("POST /api/v1/connect/kubeconfig") },
              );
              if (!res?.data) throw new Error(t("connect.noResponse"));
              result = res.data;
              break;
            }

            case "serviceaccount": {
              const res = await apiClient.post<APIEnvelope<ConnectResult>>(
                "/api/v1/connect/serviceaccount",
                {
                  name: formValues.name ?? "",
                  namespace: formValues.namespace ?? "",
                  clusterName: formValues.clusterName ?? "",
                },
              );
              if (!res?.data) throw new Error(t("connect.noResponse"));
              result = res.data;
              break;
            }

            case "bulk": {
              // Send the textarea content as flat text - the backend parses
              // "URL TOKEN [NAME]" lines (tab, comma, or whitespace separated).
              const res = await apiClient.post<APIEnvelope<ConnectResult>>(
                "/api/v1/connect/bulk",
                {
                  clusterList: formValues.clusterList ?? "",
                  skipTLSVerify: formValues.skipTLSVerify === "true",
                  namePrefix: formValues.namePrefix ?? "",
                  skipValidation: formValues.skipValidation === "true",
                },
                // Servers the server can't check in time are added unchecked, not cut off.
                { timeoutMs: routeTimeoutMs("POST /api/v1/connect/bulk") },
              );
              if (!res?.data) throw new Error(t("connect.noResponse"));
              result = res.data;
              break;
            }

            case "directory": {
              const res = await apiClient.post<APIEnvelope<ConnectResult>>(
                "/api/v1/connect/directory",
                {
                  path: formValues.path ?? "",
                  recursive: formValues.recursive === "true",
                  skipValidation: formValues.skipValidation === "true",
                },
                { timeoutMs: routeTimeoutMs("POST /api/v1/connect/directory") },
              );
              if (!res?.data) throw new Error(t("connect.noResponse"));
              result = res.data;
              break;
            }

            case "multikubeconfig": {
              // Split by `---` separator.
              const kubeconfigs = (formValues.kubeconfigs ?? "")
                .split(/^---$/m)
                .map((s: string) => s.trim())
                .filter((s: string) => s.length > 0);
              const res = await apiClient.post<APIEnvelope<ConnectResult>>(
                "/api/v1/connect/multi-kubeconfig",
                {
                  kubeconfigs,
                  skipValidation: formValues.skipValidation === "true",
                },
                { timeoutMs: routeTimeoutMs("POST /api/v1/connect/multi-kubeconfig") },
              );
              if (!res?.data) throw new Error(t("connect.noResponse"));
              result = res.data;
              break;
            }

            case "bootstrap": {
              const res = await apiClient.post<APIEnvelope<ConnectResult>>(
                "/api/v1/connect/bootstrap",
                {
                  clusterList: formValues.clusterList ?? "",
                  clusterRole: formValues.clusterRole || "view",
                  skipTLSVerify: formValues.skipTLSVerify === "true",
                  namePrefix: formValues.namePrefix ?? "",
                },
                // Clusters the server can't bootstrap in time are named in the answer, to run again.
                { timeoutMs: routeTimeoutMs("POST /api/v1/connect/bootstrap") },
              );
              if (!res?.data) throw new Error(t("connect.noResponse"));
              result = res.data;
              break;
            }

            case "sso": {
              // SSO is a two-phase flow. Phase 1: call init to get the auth
              // URL, then show it to the user with open/copy options.
              // Phase 2 happens via completeSSOConnect() after the user
              // authenticates and we detect the callback code.
              const initRes = await apiClient.post<APIEnvelope<{ authURL: string; state: string; message: string }>>(
                "/api/v1/connect/sso",
                {
                  issuerURL: formValues.issuerURL ?? "",
                  clientID: formValues.clientID ?? "",
                  clientSecret: formValues.clientSecret ?? "",
                  clusterList: formValues.clusterList ?? "",
                  scopes: formValues.scopes ?? "",
                  skipTLSVerify: formValues.skipTLSVerify === "true",
                  namePrefix: formValues.namePrefix ?? "",
                },
              );
              if (!initRes?.data?.authURL) throw new Error(t("connect.ssoNoAuthUrl"));

              // Transition to the sso-auth step (shows URL + open options).
              set({
                ssoAuthURL: initRes.data.authURL,
                ssoState: initRes.data.state,
                step: "sso-auth",
                loading: false,
              });
              return; // Don't fall through to the generic result step.
            }

            default:
              throw new Error(`Unknown connect method: ${selectedMethod.id}`);
          }

          set({
            lastResult: result,
            step: "result",
            loading: false,
          });
        } catch (err) {
          set({
            error: err instanceof Error ? err.message : t("connect.connectionFailed"),
            loading: false,
          });
        }
      },

      completeSSOConnect: async (code: string) => {
        const { ssoState } = get();
        if (!ssoState) {
          set({ error: t("connect.ssoNoSession") });
          return;
        }

        set({ loading: true, error: null, ssoPolling: false });

        try {
          const res = await apiClient.post<APIEnvelope<ConnectResult>>(
            "/api/v1/connect/sso/callback",
            { code, state: ssoState },
            { timeoutMs: routeTimeoutMs("POST /api/v1/connect/sso/callback") },
          );
          if (!res?.data) throw new Error(t("connect.noResponse"));

          set({
            lastResult: res.data,
            step: "result",
            loading: false,
            ssoAuthURL: null,
            ssoState: null,
          });
        } catch (err) {
          set({
            error: err instanceof Error ? err.message : t("connect.ssoFailed"),
            loading: false,
          });
        }
      },

      startSSOPolling: () => {
        const { ssoState } = get();
        if (!ssoState) return;

        // Clear any previous poll timer.
        if (_ssoPollTimer != null) {
          clearTimeout(_ssoPollTimer);
          _ssoPollTimer = null;
        }

        set({ ssoPolling: true, error: null });

        let pollCount = 0;
        const poll = async () => {
          const state = get();
          // Stop if no longer on sso-auth step or polling was stopped.
          if (state.step !== "sso-auth" || !state.ssoPolling || !state.ssoState) return;

          // Timeout after 60 polls (~2 minutes)
          pollCount++;
          if (pollCount > 60) {
            set({ ssoPolling: false, error: t("connect.ssoTimedOut") });
            return;
          }

          try {
            const res = await apiClient.get<APIEnvelope<{ status: string; code?: string }>>(
              `/api/v1/connect/sso/status?state=${encodeURIComponent(state.ssoState)}`,
            );
            const data = res?.data;

            if (data?.status === "ready" && data?.code) {
              // Code received - complete the flow.
              void get().completeSSOConnect(data.code);
              return;
            }

            if (data?.status === "unknown") {
              set({ ssoPolling: false, error: t("connect.ssoExpired") });
              return;
            }

            // Still pending - poll again in 2 seconds.
            _ssoPollTimer = window.setTimeout(() => void poll(), 2000);
          } catch {
            // Network error - keep polling.
            _ssoPollTimer = window.setTimeout(() => void poll(), 3000);
          }
        };

        // Start polling.
        void poll();
      },

      stopSSOPolling: () => {
        if (_ssoPollTimer != null) {
          clearTimeout(_ssoPollTimer);
          _ssoPollTimer = null;
        }
        set({ ssoPolling: false });
      },

      resetWizard: () => {
        get().stopSSOPolling();
        set({
          step: "method",
          selectedMethod: null,
          formValues: {},
          lastResult: null,
          ssoAuthURL: null,
          ssoState: null,
          ssoPolling: false,
          error: null,
        });
      },

      goBack: () => {
        const { step } = get();
        if (step === "form") {
          set({ step: "method", error: null });
        } else if (step === "sso-auth") {
          get().stopSSOPolling();
          set({ step: "form", ssoAuthURL: null, ssoState: null, ssoPolling: false, error: null });
        } else if (step === "result") {
          set({ step: "method", selectedMethod: null, formValues: {}, error: null });
        }
      },
    }),
    { name: "kubeglass-connect" },
  ),
);
