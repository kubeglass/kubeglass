// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Types for the runtime settings API (/api/v1/settings). */

/** A single setting entry returned by the backend. */
export interface SettingEntry {
  /** Machine key, e.g. "log_level". */
  readonly key: string;
  /** Human-readable label. */
  readonly label: string;
  /** Short description. */
  readonly description: string;
  /** Grouping category, e.g. "Alerting". */
  readonly category: string;
  /** Current effective value. */
  readonly value: string | number | boolean;
  /** Value used when no override is saved (env or built-in default). */
  readonly default: string | number | boolean;
  /** Where the current value comes from: "default" | "env" | "override". */
  readonly source: string;
  /** Value type. */
  readonly type: "string" | "bool" | "number";
  /** Whether this setting can be edited in the current deployment mode. */
  readonly editable: boolean;
  /** Whether changes to this setting require a server restart to take effect. */
  readonly requires_restart: boolean;
}

/** Response from GET /api/v1/settings. */
export interface SettingsResponse {
  /** All settings with effective values and metadata. */
  readonly settings: SettingEntry[];
  /** True if the server detected a local (kubeconfig) environment. */
  readonly is_local: boolean;
  /** True if any setting is editable. */
  readonly editable: boolean;
}

/** Request body for PUT /api/v1/settings. All fields optional. */
export interface SettingsUpdateRequest {
  log_level?: string;
  prometheus_url?: string;
  alert_webhook_enabled?: boolean;
  alert_webhook_url?: string;
  alert_slack_enabled?: boolean;
  alert_slack_webhook_url?: string;
  update_check?: boolean;
  /** Keys whose saved value should be removed, restoring the env or default value. */
  reset?: string[];
}
