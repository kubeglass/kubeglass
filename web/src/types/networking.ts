// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Networking resource types
//
// Services, Ingresses, NetworkPolicies, Endpoints,
// Gateway API resources, and network topology types.

import type { ObjectMeta } from './core';

// Service

export interface Service {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly type: "ClusterIP" | "NodePort" | "LoadBalancer" | "ExternalName";
    readonly clusterIP?: string;
    readonly ports?: { readonly name?: string; readonly port: number; readonly targetPort: number | string; readonly protocol: string; readonly nodePort?: number }[];
    readonly selector?: Record<string, string>;
    readonly externalIPs?: string[];
    readonly loadBalancerIP?: string;
    readonly sessionAffinity?: string;
    readonly ipFamilyPolicy?: string;
  };
  readonly status?: {
    readonly loadBalancer?: {
      readonly ingress?: { readonly ip?: string; readonly hostname?: string }[];
    };
  };
}

// Ingress

export interface Ingress {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly ingressClassName?: string;
    readonly rules?: Array<{
      readonly host?: string;
      readonly http?: {
        readonly paths: Array<{
          readonly path?: string;
          readonly pathType?: string;
          readonly backend: {
            readonly service?: { readonly name: string; readonly port: { readonly number?: number; readonly name?: string } };
          };
        }>;
      };
    }>;
    readonly tls?: Array<{ readonly hosts?: string[]; readonly secretName?: string }>;
    readonly defaultBackend?: {
      readonly service?: { readonly name: string; readonly port: { readonly number?: number; readonly name?: string } };
    };
  };
  readonly status?: {
    readonly loadBalancer?: { readonly ingress?: Array<{ readonly ip?: string; readonly hostname?: string }> };
  };
}

// NetworkPolicy

export interface NetworkPolicy {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly podSelector: { readonly matchLabels?: Record<string, string> };
    readonly policyTypes?: readonly ('Ingress' | 'Egress')[];
    readonly ingress?: Array<{
      readonly from?: Array<{ readonly podSelector?: { readonly matchLabels?: Record<string, string> }; readonly namespaceSelector?: { readonly matchLabels?: Record<string, string> }; readonly ipBlock?: { readonly cidr: string } }>;
      readonly ports?: Array<{ readonly port?: number | string; readonly protocol?: string }>;
    }>;
    readonly egress?: Array<{
      readonly to?: Array<{ readonly podSelector?: { readonly matchLabels?: Record<string, string> }; readonly namespaceSelector?: { readonly matchLabels?: Record<string, string> }; readonly ipBlock?: { readonly cidr: string } }>;
      readonly ports?: Array<{ readonly port?: number | string; readonly protocol?: string }>;
    }>;
  };
}

// Endpoints

export interface Endpoints {
  readonly metadata: ObjectMeta;
  readonly subsets?: Array<{
    readonly addresses?: Array<{ readonly ip: string; readonly targetRef?: { readonly kind: string; readonly name: string; readonly namespace?: string } }>;
    readonly notReadyAddresses?: Array<{ readonly ip: string }>;
    readonly ports?: Array<{ readonly name?: string; readonly port: number; readonly protocol?: string }>;
  }>;
}

// EndpointSlice

export interface EndpointSlice {
  readonly metadata: ObjectMeta;
  readonly addressType: "IPv4" | "IPv6" | "FQDN";
  readonly endpoints: Array<{
    readonly addresses: string[];
    readonly conditions?: {
      readonly ready?: boolean;
      readonly serving?: boolean;
      readonly terminating?: boolean;
    };
    readonly targetRef?: {
      readonly kind: string;
      readonly name: string;
      readonly namespace?: string;
      readonly uid?: string;
    };
    readonly nodeName?: string;
    readonly zone?: string;
  }>;
  readonly ports?: Array<{
    readonly name?: string;
    readonly protocol?: string;
    readonly port?: number;
    readonly appProtocol?: string;
  }>;
}

// Network Topology Types

