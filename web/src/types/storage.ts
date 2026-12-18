// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Storage resource types
//
// PersistentVolumes, PersistentVolumeClaims, StorageClasses,
// CSI drivers, and volume attachments.

import type { ObjectMeta } from './core';

// PersistentVolumeClaim

export interface PersistentVolumeClaim {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly accessModes?: string[];
    readonly resources?: { readonly requests?: { readonly storage?: string } };
    readonly storageClassName?: string;
    readonly volumeName?: string;
    readonly volumeMode?: string;
  };
  readonly status: {
    readonly phase: 'Pending' | 'Bound' | 'Lost';
    readonly capacity?: { readonly storage?: string };
    readonly accessModes?: string[];
  };
}

// PersistentVolume

export interface PersistentVolume {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly capacity?: { readonly storage?: string };
    readonly accessModes?: string[];
    readonly persistentVolumeReclaimPolicy?: string;
    readonly storageClassName?: string;
    readonly claimRef?: { readonly name: string; readonly namespace: string };
    readonly volumeMode?: string;
    readonly nfs?: { readonly server?: string; readonly path?: string };
    readonly hostPath?: { readonly path?: string };
  };
  readonly status: {
    readonly phase: 'Available' | 'Bound' | 'Released' | 'Failed';
    readonly reason?: string;
  };
}

// StorageClass

export interface StorageClass {
  readonly metadata: ObjectMeta;
  readonly provisioner: string;
  readonly reclaimPolicy?: string;
  readonly volumeBindingMode?: string;
  readonly allowVolumeExpansion?: boolean;
  readonly parameters?: Record<string, string>;
}

// CSIDriver

export interface CSIDriver {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly attachRequired?: boolean;
    readonly podInfoOnMount?: boolean;
    readonly volumeLifecycleModes?: string[];
    readonly storageCapacity?: boolean;
    readonly fsGroupPolicy?: "ReadWriteOnceWithFSType" | "File" | "None";
    readonly tokenRequests?: Array<{
      readonly audience: string;
      readonly expirationSeconds?: number;
    }>;
    readonly requiresRepublish?: boolean;
    readonly seLinuxMount?: boolean;
  };
}

// VolumeSnapshot

export interface VolumeSnapshot {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly source: {
      readonly persistentVolumeClaimName?: string;
      readonly volumeSnapshotContentName?: string;
    };
    readonly volumeSnapshotClassName?: string;
  };
  readonly status?: {
    readonly readyToUse?: boolean;
    readonly creationTime?: string;
    readonly restoreSize?: string;
    readonly boundVolumeSnapshotContentName?: string;
    readonly error?: { readonly time?: string; readonly message?: string };
  };
}

// VolumeSnapshotClass

export interface VolumeSnapshotClass {
  readonly metadata: ObjectMeta;
  readonly driver: string;
  readonly deletionPolicy: 'Delete' | 'Retain';
  readonly parameters?: Record<string, string>;
}
