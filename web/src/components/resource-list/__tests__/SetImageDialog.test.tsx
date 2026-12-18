// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Set image on a pod changes the pod's own images, the fields a pod may change in place. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn((..._args: unknown[]) => Promise.resolve({ data: {} })), post: vi.fn((..._args: unknown[]) => Promise.resolve({ data: { user: "me", results: [] } })) }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));

import { currentRegistry } from "@/kinds/registry";

import { SetImageDialog } from "../SetImageDialog";

interface PodShape { owner?: { kind: string; name: string }; hash?: string; init?: boolean; initialized?: boolean }
const pod = ({ owner, hash, init = false, initialized = true }: PodShape = {}) => ({
  apiVersion: "v1", kind: "Pod",
  metadata: {
    name: "badimage", namespace: "shop", uid: "p1", ...(hash ? { labels: { "pod-template-hash": hash } } : {}),
    ...(owner ? { ownerReferences: [{ apiVersion: "apps/v1", kind: owner.kind, name: owner.name, uid: "r1", controller: true }] } : {}),
  },
  spec: { containers: [{ name: "app", image: "nginx:doesnotexist" }], ...(init ? { initContainers: [{ name: "setup", image: "busybox:nope" }] } : {}) },
  status: { conditions: [{ type: "Initialized", status: initialized ? "True" : "False" }] },
});

function show(shape: PodShape = {}) {
  const obj = pod(shape);
  api.get.mockImplementation((path: string) => Promise.resolve(path.startsWith("/api/v1/namespaces/shop/pods/badimage") ? { data: obj } : undefined));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SetImageDialog kind={currentRegistry().resolve("pods")!} row={{ obj }} onClose={vi.fn()} />
    </QueryClientProvider>,
  );
}

describe("SetImageDialog on a pod", () => {
  it("changes the pod's image, and says the container restarts with it", async () => {
    show();
    const field = await screen.findByRole("textbox", { name: "Container app" });
    expect(screen.getByRole("dialog")).toHaveTextContent("Each container whose image changes restarts with the new one.");
    // Resources can change in place too since Kubernetes 1.33: no "only images".
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/only/i);
    fireEvent.change(field, { target: { value: "nginx:alpine" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(api.put.mock.calls[1]![0]).toBe("/api/v1/namespaces/shop/pods/badimage/yaml");
  });

  it("says a pod a controller made gets its template's image back in the next pod, naming the Deployment for a ReplicaSet's", async () => {
    show({ owner: { kind: "ReplicaSet", name: "web-5d" }, hash: "5d" });
    await screen.findByRole("textbox", { name: "Container app" });
    expect(screen.getByRole("dialog")).toHaveTextContent("Deployment web made this pod");
    cleanup();
    show({ owner: { kind: "StatefulSet", name: "db" } });
    await screen.findByRole("textbox", { name: "Container app" });
    expect(screen.getByRole("dialog")).toHaveTextContent("StatefulSet db made this pod");
  });

  // It said "Job once made this pod … To keep the new image, set it there.", but a Job's template can't change.
  it("says a Job's pod template can't change, and what to do instead", async () => {
    show({ owner: { kind: "Job", name: "once" } });
    await screen.findByRole("textbox", { name: "Container app" });
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Job once made this pod, and a Job's pod template can't change. To run it with a new image, create the Job again with that image, or for a CronJob's Job, set the image on the CronJob for its next run.",
    );
    expect(screen.getByRole("dialog")).not.toHaveTextContent("set it there");
  });

  it("says a static pod's image is in its node's file", async () => {
    show({ owner: { kind: "Node", name: "colima" } });
    await screen.findByRole("textbox", { name: "Container app" });
    expect(screen.getByRole("dialog")).toHaveTextContent("The kubelet on colima runs this pod from a file on that node");
  });

  // An init container that has run doesn't run again: changing its image changed nothing, and the dialog said it restarts.
  it("leaves out init containers once the pod is past them, and keeps them while it is in them", async () => {
    show({ init: true, initialized: true });
    await screen.findByRole("textbox", { name: "Container app" });
    expect(screen.queryByRole("textbox", { name: /setup/ })).toBeNull();
    cleanup();
    show({ init: true, initialized: false });
    expect(await screen.findByRole("textbox", { name: "Init container setup" })).toBeInTheDocument();
  });
});
