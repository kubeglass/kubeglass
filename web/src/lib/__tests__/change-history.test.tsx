// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { I18nProvider } from "@/i18n";

import { ALL_RECORDS, emptyChangesText, namespacesChangesText, namespacesUnrecordedText, partlyText, RECORDS_OF, recordsNothing, recordsRead, unreadText, unrecordedText } from "../change-history";

describe("recordsRead", () => {
  // The history lists CronJobs for the config their pod templates use.
  it("counts CronJobs it couldn't read as a gap in lists across kinds", () => {
    const history = { state: "done" as const, unread: ["cronjobs"] };
    expect(recordsRead(history, ALL_RECORDS)).toBe("unread");
    expect(unreadText(history)).toBe("CronJobs");
  });

  it("counts the workloads a config's history depends on for a ConfigMap or Secret", () => {
    for (const workload of ["deployments", "statefulsets", "daemonsets", "cronjobs"]) {
      const history = { state: "done" as const, unread: [workload] };
      expect(recordsRead(history, RECORDS_OF.configmaps!)).toBe("unread");
      expect(recordsRead(history, RECORDS_OF.secrets!)).toBe("unread");
    }
    expect(recordsRead({ state: "done", unread: ["replicasets"] }, RECORDS_OF.configmaps!)).toBe("read");
  });
});

describe("emptyChangesText", () => {
  function Text() {
    return <p>{emptyChangesText({ state: "done", unread: ["secrets"] }, "")}</p>;
  }

  it("joins its two sentences without a space in Japanese", async () => {
    render(<I18nProvider locale="ja"><Text /></I18nProvider>);
    await waitFor(() => expect(screen.getByRole("paragraph").textContent).toMatch(/。/));
    expect(screen.getByRole("paragraph").textContent).not.toMatch(/。 /);
  });

  it("joins them with a space in English", () => {
    render(<I18nProvider locale="en"><Text /></I18nProvider>);
    expect(screen.getByRole("paragraph").textContent).toMatch(/\. KubeGlass couldn't read/);
  });
});

// Credentials bound in some namespaces only: KubeGlass records the kinds
// there, one namespace at a time, up to a limit.
describe("what KubeGlass records with credentials limited to some namespaces", () => {
  const EVERY_KIND = ["deployments", "statefulsets", "daemonsets", "cronjobs", "services", "ingresses", "configmaps", "secrets", "horizontalpodautoscalers"];

  it("says why a namespace isn't recorded: its credentials, or the limit", () => {
    const recording = { unrecorded: ["deployments", "secrets"], partlyRecorded: [{ resource: "secrets", namespaces: [], leftOut: ["web"], leftOutCount: 4 }] };
    expect(unrecordedText(recording.unrecorded, recording, "web")).toBe(
      "KubeGlass doesn't record changes to deployments in this namespace: its credentials for this cluster may not list them here. "
      + "KubeGlass doesn't record changes to secrets in this namespace: its credentials for this cluster allow more namespaces than it watches one by one, and this one is left out.",
    );
    expect(unrecordedText(EVERY_KIND, { unrecorded: EVERY_KIND }, "web")).toMatch(/^KubeGlass can't record changes in this namespace:/);
    expect(unrecordedText(EVERY_KIND, { unrecorded: EVERY_KIND })).toMatch(/^KubeGlass can't record changes in this cluster:.* add the ones you work in under Settings › Clusters › Allowed namespaces/);
    expect(recordsNothing({ unrecorded: EVERY_KIND })).toBe(true);
    expect(recordsNothing({ unrecorded: ["secrets"] })).toBe(false);
    expect(unrecordedText([], recording, "web")).toBe("");
  });

  it("names the namespaces each kind is recorded in, and how many it leaves out", () => {
    const recording = {
      partlyRecorded: [
        { resource: "deployments", namespaces: ["a", "b", "c", "d", "e"], leftOutCount: 1 },
        { resource: "secrets", namespaces: ["a", "b", "c", "d", "e"], leftOutCount: 1 },
        { resource: "services", namespaces: null },
      ],
    };
    expect(partlyText(recording, undefined)).toBe(
      "KubeGlass records changes to deployments and secrets only in a, b, c and 2 more: its credentials here may not list them in other namespaces. "
      + "KubeGlass records changes to services only in some namespaces: its credentials here may not list them in other namespaces. "
      + "Its credentials allow one more namespace, which it leaves out: it watches a limited number of namespaces one by one.",
    );
    const all = { partlyRecorded: EVERY_KIND.map((resource) => ({ resource, namespaces: ["shop"] })) };
    expect(partlyText(all, undefined)).toBe("KubeGlass records changes only in shop: its credentials here may not list what it records in other namespaces.");
    expect(partlyText({ partlyRecorded: [] }, undefined)).toBe("");
  });

  it("names the records read where the kinds aren't recorded, and only those", () => {
    const recording = { partlyRecorded: [{ resource: "deployments", namespaces: ["shop"] }] };
    const history = { state: "done" as const, partlyRead: [{ resource: "deployments", namespaces: ["shop"] }, { resource: "replicasets", namespaces: ["shop", "pay"] }, { resource: "helmreleases", namespaces: ["shop", "pay"] }] };
    expect(partlyText(recording, history)).toBe(
      "KubeGlass records changes to deployments only in shop: its credentials here may not list them in other namespaces. "
      + "KubeGlass read ReplicaSets and Helm releases from the cluster's records only in shop and pay.",
    );
  });
});

// An application's or a project's namespaces, their answers merged
// (hooks/cluster/useNamespacesData mergeRecording).
describe("what KubeGlass records in a page's namespaces", () => {
  const EVERY_KIND = ["deployments", "statefulsets", "daemonsets", "cronjobs", "services", "ingresses", "configmaps", "secrets", "horizontalpodautoscalers"];

  it("says of one namespace what the Timeline says of it", () => {
    const recording = { unrecorded: ["deployments", "secrets"], partlyRecorded: [{ resource: "secrets", namespaces: [], leftOut: ["web"], leftOutCount: 1 }] };
    expect(namespacesUnrecordedText(recording, undefined, ["web"])).toBe(unrecordedText(recording.unrecorded, recording, "web"));
    expect(namespacesUnrecordedText({ unrecorded: EVERY_KIND, partlyRecorded: [] }, undefined, ["web"])).toMatch(/^KubeGlass can't record changes in this namespace:/);
    expect(namespacesUnrecordedText({ unrecorded: [], partlyRecorded: [] }, undefined, ["web"])).toBe("");
    expect(namespacesUnrecordedText({ unrecorded: EVERY_KIND, partlyRecorded: [] }, undefined, [])).toBe("");
  });

  it("says which kinds it records in none of several, and why", () => {
    expect(namespacesUnrecordedText({ unrecorded: EVERY_KIND, partlyRecorded: [] }, undefined, ["shop", "pay"])).toBe(
      "KubeGlass can't record changes in these namespaces: its credentials for this cluster may not list what it records there.",
    );
    const leftOut = EVERY_KIND.map((resource) => ({ resource, namespaces: [], leftOut: ["shop", "pay"], leftOutCount: 2 }));
    expect(namespacesUnrecordedText({ unrecorded: EVERY_KIND, partlyRecorded: leftOut }, undefined, ["shop", "pay"])).toBe(
      "KubeGlass doesn't record changes in these namespaces: its credentials for this cluster allow more namespaces than it watches one by one, and these are left out.",
    );
    const some = { unrecorded: ["deployments", "secrets"], partlyRecorded: [{ resource: "secrets", namespaces: [], leftOut: ["shop", "pay"], leftOutCount: 2 }] };
    expect(namespacesUnrecordedText(some, undefined, ["shop", "pay"])).toBe(
      "KubeGlass doesn't record changes to deployments in these namespaces: its credentials for this cluster may not list them there. "
      + "KubeGlass doesn't record changes to secrets in these namespaces: its credentials for this cluster allow more namespaces than it watches one by one, and these are left out.",
    );
  });

  it("says which kinds it records in some of them only, where, and how many of them it leaves out", () => {
    const recording = {
      unrecorded: ["secrets"],
      partlyRecorded: [
        { resource: "deployments", namespaces: ["shop"], leftOut: ["pay"], leftOutCount: 1 },
        { resource: "configmaps", namespaces: ["shop"] },
        { resource: "secrets", namespaces: [], leftOut: ["pay"], leftOutCount: 1 },
      ],
    };
    expect(namespacesUnrecordedText(recording, undefined, ["shop", "pay", "web"])).toBe(
      "KubeGlass doesn't record changes to secrets in these namespaces: its credentials for this cluster may not list them there. "
      + "KubeGlass records changes to deployments and configmaps only in shop: its credentials here may not list them in other namespaces. "
      + "Its credentials allow one more namespace, which it leaves out: it watches a limited number of namespaces one by one.",
    );
    const all = { unrecorded: [], partlyRecorded: EVERY_KIND.map((resource) => ({ resource, namespaces: ["shop"] })) };
    expect(namespacesUnrecordedText(all, undefined, ["shop", "pay"])).toBe("KubeGlass records changes only in shop: its credentials here may not list what it records in other namespaces.");
    // Recorded somewhere among them the user may not list it in: the answers don't say where.
    expect(namespacesUnrecordedText({ unrecorded: [], partlyRecorded: [{ resource: "secrets", namespaces: [] }] }, undefined, ["shop", "pay"])).toBe(
      "KubeGlass records changes to secrets only in some namespaces: its credentials here may not list them in other namespaces.",
    );
  });

  describe("namespacesChangesText", () => {
    const read = "No changes here.";
    const done = { state: "done" as const };

    it("says nothing changed once the cluster's records were read and every kind is recorded", () => {
      const recording = { unrecorded: [], partlyRecorded: [], namespaces: ["shop", "pay"] };
      expect(namespacesChangesText({ recording, history: done }, read, 0)).toEqual({ empty: read, notes: [] });
      expect(namespacesChangesText({ recording, history: { state: "done", unread: ["replicasets"] } }, read, 2)).toEqual({
        empty: expect.any(String),
        notes: ["KubeGlass couldn't read ReplicaSets from the cluster's records, so some changes from before it started may be missing."],
      });
    });

    // "No changes recorded" next to "KubeGlass can't record changes here" would contradict it.
    it("doesn't say nothing changed where KubeGlass doesn't record some kinds", () => {
      const recording = { unrecorded: ["secrets"], partlyRecorded: [{ resource: "deployments", namespaces: ["shop"] }], namespaces: ["shop", "pay"] };
      const { empty, notes } = namespacesChangesText({ recording, history: done }, read, 0);
      expect(empty).toBe("No changes to show.");
      expect(notes).toEqual([namespacesUnrecordedText(recording, done, recording.namespaces)]);
      expect(notes[0]).toMatch(/^KubeGlass doesn't record changes to secrets in these namespaces: .* KubeGlass records changes to deployments only in shop:/);
      expect(namespacesChangesText({ recording, history: { state: "done", unread: ["replicasets"] } }, read, 0).empty).toBe(
        "No changes to show. KubeGlass couldn't read ReplicaSets from the cluster's records, so some changes from before it started may be missing.",
      );
      expect(namespacesChangesText({ recording, history: { state: "reading" } }, read, 0).empty).toMatch(/^Nothing yet: KubeGlass is still reading/);
    });

    // The records follow the credentials: read where the kinds are recorded, which goes without saying.
    it("says which records were read in some of them only, where the kinds aren't recorded", () => {
      const recording = { unrecorded: [], partlyRecorded: [{ resource: "deployments", namespaces: ["shop"] }], namespaces: ["shop", "pay"] };
      const history = { state: "done" as const, unread: ["helmreleases"], partlyRead: [{ resource: "replicasets", namespaces: ["shop"] }, { resource: "configmaps", namespaces: [] }] };
      expect(namespacesChangesText({ recording, history }, read, 1).notes).toEqual([
        "KubeGlass records changes to deployments only in shop: its credentials here may not list them in other namespaces. "
        + "KubeGlass read ConfigMaps from the cluster's records only in some namespaces.",
        "KubeGlass couldn't read Helm releases from the cluster's records, so some changes from before it started may be missing.",
      ]);
      // Read in some of them only, while every kind is recorded in all: not that nothing changed in the records.
      const all = { unrecorded: [], partlyRecorded: [], namespaces: ["shop", "pay"] };
      expect(namespacesChangesText({ recording: all, history: { state: "done", partlyRead: [{ resource: "replicasets", namespaces: ["shop"] }] } }, read, 0)).toEqual({
        empty: "No changes to show.",
        notes: ["KubeGlass read ReplicaSets from the cluster's records only in shop."],
      });
    });

    it("says why when it records nothing there, once", () => {
      const recording = { unrecorded: EVERY_KIND, partlyRecorded: [], namespaces: ["pay"] };
      const text = "KubeGlass can't record changes in this namespace: its credentials for this cluster may not list what it records here.";
      expect(namespacesChangesText({ recording, history: done }, read, 0)).toEqual({ empty: text, notes: [] });
      expect(namespacesChangesText({ recording, history: done }, read, 1)).toEqual({ empty: text, notes: [text] });
    });

    it("says nothing of what is recorded while an answer is on its way or some failed, nor that nothing changed", () => {
      expect(namespacesChangesText({ history: done }, read, 3)).toEqual({ empty: read, notes: [] });
      const recording = { unrecorded: ["secrets"], partlyRecorded: [], namespaces: ["shop"] };
      expect(namespacesChangesText({ recording, history: done, failed: ["pay"] }, read, 0)).toEqual({ empty: "No changes to show.", notes: [] });
      expect(namespacesChangesText({ recording, history: done, failed: ["pay"] }, read, 2)).toEqual({ empty: "No changes to show.", notes: [] });
    });
  });
});
