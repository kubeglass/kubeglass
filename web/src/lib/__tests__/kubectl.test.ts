// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { onContext } from "../kubectl";

describe("onContext", () => {
  it("puts --context right after kubectl and oc, so words after -- stay the container's", () => {
    expect(onContext("kubectl exec -it 'web' -n 'shop' -- /bin/sh", "kind-dev")).toBe("kubectl --context 'kind-dev' exec -it 'web' -n 'shop' -- /bin/sh");
    expect(onContext("oc get route 'web'", "ocp")).toBe("oc --context 'ocp' get route 'web'");
  });

  it("gives velero --kubecontext, and quotes a context with shell characters", () => {
    expect(onContext("velero backup create 'shop-backup'", "it's $prod")).toBe(`velero backup create 'shop-backup' --kubecontext 'it'\\''s $prod'`);
  });

  it("leaves a command alone without a context, and another program's always", () => {
    expect(onContext("kubectl get pods", undefined)).toBe("kubectl get pods");
    expect(onContext("kubectl get pods", "")).toBe("kubectl get pods");
    expect(onContext("stern web", "kind-dev")).toBe("stern web");
  });
});
