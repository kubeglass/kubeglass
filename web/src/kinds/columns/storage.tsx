// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { t } from "@/i18n";
import { quantityValue } from "@/lib/quantity";

import type { KindExtras } from "../types";
import { col, type Column, get, type KubeObject, Mono, Muted, ObjectLink, type Row, str } from "./helpers";
import { Line, yesNo } from "./network";

const h = (key: string) => () => t(`resourceList.col.${key}`);

const strings = (obj: unknown, path: string): string[] => {
  const v = get(obj, path);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
};

const ACCESS_MODES: Record<string, string> = {
  ReadWriteOnce: "RWO",
  ReadOnlyMany: "ROX",
  ReadWriteMany: "RWX",
  ReadWriteOncePod: "RWOP",
};

/** "RWO, ROX": access modes as kubectl abbreviates them. */
export function accessModes(modes: string[]): string {
  return modes.map((m) => ACCESS_MODES[m] ?? m).join(", ");
}

function AccessModes({ modes }: { modes: string[] }) {
  if (modes.length === 0) return <Muted />;
  return (
    <Line>
      <span className="kg-list-above cursor-default truncate text-content-secondary" title={modes.join("\n")}>{accessModes(modes)}</span>
    </Line>
  );
}

/** A claim's modes once bound, the requested ones before. */
const claimModes = (obj: unknown) => {
  const bound = strings(obj, "status.accessModes");
  return bound.length ? bound : strings(obj, "spec.accessModes");
};

interface ClaimSize {
  /** What the claim has: the bound capacity, or the request while pending. */
  size: string;
  bytes: number | undefined;
  /** A larger request than the bound capacity: the volume is being expanded. */
  expandingTo?: string;
}

export function claimSize(obj: unknown): ClaimSize {
  const requested = str(obj, "spec.resources.requests.storage");
  const actual = str(obj, "status.capacity.storage");
  if (!actual) return { size: requested, bytes: quantityValue(requested) };
  const bytes = quantityValue(actual);
  const want = quantityValue(requested);
  if (want !== undefined && bytes !== undefined && want > bytes) return { size: actual, bytes, expandingTo: requested };
  return { size: actual, bytes };
}

function ClaimCapacity({ obj }: { obj: KubeObject }) {
  const c = claimSize(obj);
  if (!c.size) return <Muted />;
  return (
    <span className="block whitespace-nowrap tabular-nums">
      {c.size}
      {c.expandingTo && (
        <span className="kg-list-above cursor-default text-status-info" title={t("resourceList.storage.expanding", { size: c.expandingTo })}> → {c.expandingTo}</span>
      )}
    </span>
  );
}

const storageClassLink = (row: Row) => {
  const name = str(row.obj, "spec.storageClassName");
  return name ? <Line><ObjectLink kind="StorageClass" apiVersion="storage.k8s.io/v1" name={name} /></Line> : <Muted />;
};

const volumeMode = (obj: unknown) => str(obj, "spec.volumeMode") || "Filesystem";

const plain = (text: string) => (text ? <span className="block truncate text-content-secondary">{text}</span> : <Muted />);

const yesNoText = (v: boolean) => (v ? t("resourceList.yes") : t("resourceList.no"));

const claims: Column[] = [
  col({
    id: "volume", priority: 4, header: h("volume"), width: "minmax(9rem, 1.4fr)",
    sort: (r) => str(r.obj, "spec.volumeName"),
    cell: (r) => {
      const pv = str(r.obj, "spec.volumeName");
      return pv ? <Line><ObjectLink kind="PersistentVolume" apiVersion="v1" name={pv} /></Line> : <Muted />;
    },
  }),
  col({
    id: "capacity", priority: 2, header: h("capacity"), width: "7rem", align: "end",
    sort: (r) => claimSize(r.obj).bytes,
    text: (r) => claimSize(r.obj).size,
    cell: (r) => <ClaimCapacity obj={r.obj} />,
  }),
  col({ id: "accessModes", priority: 3, header: h("accessModes"), width: "6.5rem", sort: (r) => accessModes(claimModes(r.obj)), cell: (r) => <AccessModes modes={claimModes(r.obj)} /> }),
  col({ id: "storageClass", priority: 3, header: h("storageClass"), width: "minmax(7rem, 1fr)", sort: (r) => str(r.obj, "spec.storageClassName"), cell: storageClassLink }),
  col({ id: "volumeMode", header: h("volumeMode"), width: "6.5rem", wide: true, sort: (r) => volumeMode(r.obj), cell: (r) => plain(volumeMode(r.obj)) }),
];

/** Where a volume's data lives: the CSI driver, or the in-tree source with its path. */
export function volumeSource(obj: unknown): string {
  const spec = get(obj, "spec");
  if (!spec || typeof spec !== "object") return "";
  const driver = str(spec, "csi.driver");
  if (driver) return driver;
  if (get(spec, "hostPath")) return `hostPath ${str(spec, "hostPath.path")}`.trim();
  if (get(spec, "local")) return `local ${str(spec, "local.path")}`.trim();
  if (get(spec, "nfs")) return /* i18n-ignore */ `nfs ${str(spec, "nfs.server")}:${str(spec, "nfs.path")}`;
  const known = ["awsElasticBlockStore", "azureDisk", "azureFile", "cephfs", "cinder", "fc", "flexVolume", "flocker", "gcePersistentDisk", "glusterfs", "iscsi", "photonPersistentDisk", "portworxVolume", "quobyte", "rbd", "scaleIO", "storageos", "vsphereVolume"];
  return known.find((k) => get(spec, k)) ?? "";
}

const claimRef = (obj: unknown) => ({ namespace: str(obj, "spec.claimRef.namespace"), name: str(obj, "spec.claimRef.name") });

const volumes: Column[] = [
  col({ id: "capacity", priority: 2, header: h("capacity"), width: "5.5rem", align: "end", sort: (r) => quantityValue(str(r.obj, "spec.capacity.storage")), text: (r) => str(r.obj, "spec.capacity.storage"), cell: (r) => (str(r.obj, "spec.capacity.storage") ? <span className="tabular-nums">{str(r.obj, "spec.capacity.storage")}</span> : <Muted />) }),
  col({ id: "accessModes", priority: 3, header: h("accessModes"), width: "6.5rem", sort: (r) => accessModes(strings(r.obj, "spec.accessModes")), cell: (r) => <AccessModes modes={strings(r.obj, "spec.accessModes")} /> }),
  col({ id: "reclaimPolicy", priority: 4, header: h("reclaimPolicy"), width: "7rem", sort: (r) => str(r.obj, "spec.persistentVolumeReclaimPolicy"), cell: (r) => plain(str(r.obj, "spec.persistentVolumeReclaimPolicy")) }),
  col({
    id: "claim", priority: 2, header: h("claim"), width: "minmax(10rem, 1.5fr)",
    sort: (r) => {
      const c = claimRef(r.obj);
      return c.name ? `${c.namespace}/${c.name}` : "";
    },
    cell: (r) => {
      const c = claimRef(r.obj);
      return c.name ? <Line><ObjectLink kind="PersistentVolumeClaim" apiVersion="v1" namespace={c.namespace} name={c.name}>{`${c.namespace}/${c.name}`}</ObjectLink></Line> : <Muted />;
    },
  }),
  col({ id: "storageClass", priority: 3, header: h("storageClass"), width: "minmax(7rem, 1fr)", sort: (r) => str(r.obj, "spec.storageClassName"), cell: storageClassLink }),
  col({ id: "volumeMode", header: h("volumeMode"), width: "6.5rem", wide: true, sort: (r) => volumeMode(r.obj), cell: (r) => plain(volumeMode(r.obj)) }),
  col({ id: "source", header: h("source"), width: "minmax(9rem, 1.2fr)", wide: true, sort: (r) => volumeSource(r.obj), cell: (r) => (volumeSource(r.obj) ? <Mono className="block text-content-secondary">{volumeSource(r.obj)}</Mono> : <Muted />) }),
];

/** The default class, by its annotation (and the beta one older clusters still set). */
export function isDefaultClass(obj: KubeObject): boolean {
  const a = obj.metadata.annotations ?? {};
  return a["storageclass.kubernetes.io/is-default-class"] === "true" || a["storageclass.beta.kubernetes.io/is-default-class"] === "true";
}

/** "type=gp3, fsType=ext4". */
export function parametersText(obj: unknown): string {
  const p = get(obj, "parameters");
  return p && typeof p === "object" ? Object.entries(p as Record<string, string>).map(([k, v]) => `${k}=${v}`).join(", ") : "";
}

// Fields the API server defaults when they are left out.
const reclaimPolicy = (obj: unknown) => str(obj, "reclaimPolicy") || "Delete";
const bindingMode = (obj: unknown) => str(obj, "volumeBindingMode") || "Immediate";

const storageClasses: Column[] = [
  col({
    id: "default", priority: 2, header: h("default"), width: "5rem",
    sort: (r) => (isDefaultClass(r.obj) ? 0 : 1),
    text: (r) => (isDefaultClass(r.obj) ? t("resourceList.col.default") : ""),
    cell: (r) => yesNo(isDefaultClass(r.obj)),
  }),
  col({ id: "provisioner", priority: 2, header: h("provisioner"), width: "minmax(10rem, 1.5fr)", sort: (r) => str(r.obj, "provisioner"), cell: (r) => <Mono className="block text-content-secondary">{str(r.obj, "provisioner") || "–"}</Mono> }),
  col({ id: "reclaimPolicy", priority: 4, header: h("reclaimPolicy"), width: "7rem", sort: (r) => reclaimPolicy(r.obj), cell: (r) => plain(reclaimPolicy(r.obj)) }),
  col({ id: "bindingMode", priority: 4, header: h("bindingMode"), width: "minmax(8rem, 1fr)", sort: (r) => bindingMode(r.obj), cell: (r) => plain(bindingMode(r.obj)) }),
  col({ id: "expandable", priority: 4, header: h("expandable"), width: "6rem", sort: (r) => (get(r.obj, "allowVolumeExpansion") === true ? 0 : 1), text: (r) => yesNoText(get(r.obj, "allowVolumeExpansion") === true), cell: (r) => yesNo(get(r.obj, "allowVolumeExpansion") === true) }),
  col({ id: "parameters", header: h("parameters"), width: "minmax(10rem, 1.5fr)", wide: true, sort: (r) => parametersText(r.obj), cell: (r) => (parametersText(r.obj) ? <Mono className="block text-content-secondary">{parametersText(r.obj)}</Mono> : <Muted />) }),
];

// CSI drivers, with the API server's defaults for fields left out.
const attachRequired = (obj: unknown) => get(obj, "spec.attachRequired") !== false;
const podInfoOnMount = (obj: unknown) => get(obj, "spec.podInfoOnMount") === true;
const storageCapacity = (obj: unknown) => get(obj, "spec.storageCapacity") === true;
const lifecycleModes = (obj: unknown) => {
  const modes = strings(obj, "spec.volumeLifecycleModes");
  return (modes.length ? modes : ["Persistent"]).join(", ");
};
const fsGroupPolicy = (obj: unknown) => str(obj, "spec.fsGroupPolicy") || "ReadWriteOnceWithFSType";

const boolColumn = (id: string, width: string, value: (obj: unknown) => boolean, wide?: boolean): Column =>
  col({ id, header: h(id), width, wide, sort: (r) => (value(r.obj) ? 0 : 1), text: (r) => yesNoText(value(r.obj)), cell: (r) => yesNo(value(r.obj)) });

const csiDrivers: Column[] = [
  boolColumn("attachRequired", "7.5rem", attachRequired),
  boolColumn("podInfoOnMount", "8.5rem", podInfoOnMount),
  col({ id: "lifecycleModes", priority: 3, header: h("lifecycleModes"), width: "minmax(8rem, 1fr)", sort: (r) => lifecycleModes(r.obj), cell: (r) => plain(lifecycleModes(r.obj)) }),
  col({ id: "fsGroupPolicy", priority: 4, header: h("fsGroupPolicy"), width: "minmax(9rem, 1.2fr)", sort: (r) => fsGroupPolicy(r.obj), cell: (r) => plain(fsGroupPolicy(r.obj)) }),
  boolColumn("storageCapacity", "8rem", storageCapacity, true),
];

export const STORAGE_EXTRAS: Record<string, KindExtras> = {
  persistentvolumeclaims: { columns: claims },
  persistentvolumes: { columns: volumes },
  storageclasses: { columns: storageClasses },
  csidrivers: { columns: csiDrivers },
};
