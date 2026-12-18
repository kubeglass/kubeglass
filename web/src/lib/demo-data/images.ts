// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Container image inventory, worked out from the demo pods the
 * way HandleImages in internal/api/image_handlers.go does it.
 */
import { envelope } from "./helpers";
import { DEMO_PODS } from "./top-resources";

/** Port of parseImageRef in internal/api/image_handlers.go. */
function parseImageRef(ref: string): { registry: string; repository: string; tag: string } {
  let img = ref;
  let tag = "";
  const at = img.indexOf("@sha256:");
  if (at >= 0) {
    tag = img.slice(at + 1);
    img = img.slice(0, at);
  }
  if (!tag) {
    const colon = img.lastIndexOf(":");
    if (colon >= 0 && !img.slice(colon + 1).includes("/")) {
      tag = img.slice(colon + 1);
      img = img.slice(0, colon);
    }
  }
  const slash = img.indexOf("/");
  let registry = "docker.io";
  let repository: string;
  if (slash < 0) {
    repository = `library/${img}`;
  } else {
    const first = img.slice(0, slash);
    if (first.includes(".") || first.includes(":") || first === "localhost") {
      registry = first;
      repository = img.slice(slash + 1);
    } else {
      repository = img;
    }
  }
  return { registry, repository, tag: tag || "latest" };
}

function demoImages(namespace = "") {
  const pods = namespace ? DEMO_PODS.filter((p) => p.namespace === namespace) : DEMO_PODS;
  const byImage = new Map<string, { podCount: number; namespaces: Set<string> }>();
  for (const pod of pods) {
    const a = byImage.get(pod.image) ?? { podCount: 0, namespaces: new Set<string>() };
    a.podCount++;
    a.namespaces.add(pod.namespace);
    byImage.set(pod.image, a);
  }

  const images = [...byImage].map(([image, a]) => {
    const { registry, repository, tag } = parseImageRef(image);
    return {
      image,
      registry,
      repository,
      tag,
      podCount: a.podCount,
      namespaces: [...a.namespaces].sort(),
      // Tagged images default to IfNotPresent; none set a policy explicitly.
      pullPolicy: "IfNotPresent",
      hasDigest: image.includes("@sha256:"),
      isLatest: tag === "latest",
      // One container per demo pod.
      containers: a.podCount,
    };
  });
  images.sort((x, y) => y.podCount - x.podCount || x.image.localeCompare(y.image));

  const summary = {
    totalImages: images.length,
    totalPods: pods.length,
    latestCount: images.filter((i) => i.isLatest).length,
    noDigestCount: images.filter((i) => !i.hasDigest).length,
    uniqueRegistries: new Set(images.map((i) => i.registry)).size,
  };

  return { images, summary };
}

/** The images the server returns for a request's query (namespace). */
export function demoImagesFor(query: string) {
  return envelope(demoImages(new URLSearchParams(query).get("namespace") ?? ""));
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/images", () => envelope(demoImages())],
];
