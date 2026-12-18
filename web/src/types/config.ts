// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Configuration resource types
//
// ConfigMaps, Secrets, ServiceAccounts, and LimitRanges.

import type { ObjectMeta } from './core';

// ConfigMap

export interface ConfigMap {
  readonly metadata: ObjectMeta;
  readonly data?: Record<string, string>;
  readonly binaryData?: Record<string, string>;
}

// Secret

export interface Secret {
  readonly metadata: ObjectMeta;
  readonly type?: string;
  readonly data?: Record<string, string>;
  readonly stringData?: Record<string, string>;
}

// ServiceAccount

export interface ServiceAccount {
  readonly metadata: ObjectMeta;
  readonly secrets?: Array<{ readonly name: string }>;
  readonly imagePullSecrets?: Array<{ readonly name: string }>;
  readonly automountServiceAccountToken?: boolean;
}

// LimitRange

export interface LimitRange {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly limits: Array<{
      readonly type: string;
      readonly default?: Record<string, string>;
      readonly defaultRequest?: Record<string, string>;
      readonly max?: Record<string, string>;
      readonly min?: Record<string, string>;
    }>;
  };
}
