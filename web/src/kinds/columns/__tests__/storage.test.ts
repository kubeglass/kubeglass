// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { sortRows } from "@/components/resource-list/listState";
import type { KubeObject, Row } from "@/kinds/types";

import { accessModes, claimSize, isDefaultClass, parametersText, STORAGE_EXTRAS, volumeSource } from "../storage";

const obj = (name: string, rest: Record<string, unknown> = {}, meta: Partial<KubeObject["metadata"]> = {}): KubeObject => ({
  metadata: { name, uid: name, ...meta },
  ...rest,
});
const row = (o: KubeObject): Row => ({ obj: o });
const names = (rows: Row[]) => rows.map((r) => r.obj.metadata.name);
const columns = (kind: string) => STORAGE_EXTRAS[kind]!.columns!;

describe("access modes", () => {
  it("abbreviates as kubectl does", () => {
    expect(accessModes(["ReadWriteOnce"])).toBe("RWO");
    expect(accessModes(["ReadWriteOnce", "ReadOnlyMany"])).toBe("RWO, ROX");
    expect(accessModes(["ReadWriteMany", "ReadWriteOncePod"])).toBe("RWX, RWOP");
    expect(accessModes(["SomethingNew"])).toBe("SomethingNew");
    expect(accessModes([])).toBe("");
  });
});

describe("claim capacity", () => {
  const pvc = (requested?: string, actual?: string) =>
    obj("c", { spec: { resources: { requests: requested ? { storage: requested } : {} } }, status: actual ? { capacity: { storage: actual } } : {} });

  it("shows the request while pending and the capacity once bound", () => {
    expect(claimSize(pvc("10Gi"))).toEqual({ size: "10Gi", bytes: 10 * 2 ** 30 });
    expect(claimSize(pvc("10Gi", "10Gi"))).toEqual({ size: "10Gi", bytes: 10 * 2 ** 30 });
    // Provisioners may round up; a bigger volume than asked is not an expansion.
    expect(claimSize(pvc("1G", "1Gi"))).toEqual({ size: "1Gi", bytes: 2 ** 30 });
    expect(claimSize(pvc())).toEqual({ size: "", bytes: undefined });
  });

  it("notices an expansion in progress", () => {
    expect(claimSize(pvc("20Gi", "10Gi"))).toEqual({ size: "10Gi", bytes: 10 * 2 ** 30, expandingTo: "20Gi" });
  });

  it("sorts by size, not by text", () => {
    const rows = [
      obj("ten", { spec: { resources: { requests: { storage: "10Gi" } } } }),
      obj("half", { spec: { resources: { requests: { storage: "500Mi" } } } }),
      obj("tera", { spec: { resources: { requests: { storage: "1Ti" } } }, status: { capacity: { storage: "1Ti" } } }),
      obj("one", { spec: { resources: { requests: { storage: "1Gi" } } } }),
    ].map(row);
    expect(names(sortRows(rows, { column: "capacity", dir: "asc" }, columns("persistentvolumeclaims")))).toEqual(["half", "one", "ten", "tera"]);
  });

  it("sorts volumes by size too", () => {
    const pv = (name: string, storage: string) => obj(name, { spec: { capacity: { storage } } });
    const rows = [pv("b", "100Gi"), pv("a", "8Gi"), pv("c", "512Mi")].map(row);
    expect(names(sortRows(rows, { column: "capacity", dir: "desc" }, columns("persistentvolumes")))).toEqual(["b", "a", "c"]);
  });
});

describe("volume source", () => {
  it("names the CSI driver or the in-tree source", () => {
    expect(volumeSource(obj("v", { spec: { csi: { driver: "ebs.csi.aws.com", volumeHandle: "vol-1" } } }))).toBe("ebs.csi.aws.com");
    expect(volumeSource(obj("v", { spec: { hostPath: { path: "/var/lib/rancher/k3s/storage/pvc-1" } } }))).toBe("hostPath /var/lib/rancher/k3s/storage/pvc-1");
    expect(volumeSource(obj("v", { spec: { local: { path: "/mnt/disks/ssd1" } } }))).toBe("local /mnt/disks/ssd1");
    expect(volumeSource(obj("v", { spec: { nfs: { server: "10.0.0.5", path: "/exports" } } }))).toBe("nfs 10.0.0.5:/exports");
    expect(volumeSource(obj("v", { spec: { gcePersistentDisk: { pdName: "disk-1" } } }))).toBe("gcePersistentDisk");
    expect(volumeSource(obj("v", { spec: {} }))).toBe("");
  });
});

describe("storage classes", () => {
  it("finds the default class by either annotation", () => {
    expect(isDefaultClass(obj("a", {}, { annotations: { "storageclass.kubernetes.io/is-default-class": "true" } }))).toBe(true);
    expect(isDefaultClass(obj("b", {}, { annotations: { "storageclass.beta.kubernetes.io/is-default-class": "true" } }))).toBe(true);
    expect(isDefaultClass(obj("c", {}, { annotations: { "storageclass.kubernetes.io/is-default-class": "false" } }))).toBe(false);
    expect(isDefaultClass(obj("d"))).toBe(false);
  });

  it("puts the default class first", () => {
    const rows = [obj("b"), obj("a"), obj("std", {}, { annotations: { "storageclass.kubernetes.io/is-default-class": "true" } })].map(row);
    expect(names(sortRows(rows, { column: "default", dir: "asc" }, columns("storageclasses")))).toEqual(["std", "a", "b"]);
  });

  it("prints parameters as key=value", () => {
    expect(parametersText(obj("gp3", { parameters: { type: "gp3", fsType: "ext4" } }))).toBe("type=gp3, fsType=ext4");
    expect(parametersText(obj("none"))).toBe("");
  });
});

describe("CSI drivers", () => {
  const text = (kind: string, id: string, o: KubeObject) => columns(kind).find((c) => c.id === id)!.text!(row(o), {});

  it("reads left-out fields as the API server defaults them", () => {
    const bare = obj("d", { spec: {} });
    expect(text("csidrivers", "attachRequired", bare)).toBe("Yes");
    expect(text("csidrivers", "podInfoOnMount", bare)).toBe("No");
    const sort = (id: string) => columns("csidrivers").find((c) => c.id === id)!.sort!(row(bare), {});
    expect(sort("lifecycleModes")).toBe("Persistent");
    expect(sort("fsGroupPolicy")).toBe("ReadWriteOnceWithFSType");
  });
});
