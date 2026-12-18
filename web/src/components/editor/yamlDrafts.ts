// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * YAML edits not applied yet, by object, for this browser tab. The detail
 * page asks before a tab change or a link drops them; when the page is left
 * some other way (the browser's back button, the palette) they are still in
 * the editor on the way back.
 */

export interface YamlDraft {
  /** The server's version the edits started from. */
  base: string;
  text: string;
}

const drafts = new Map<string, YamlDraft>();

/**
 * The key a draft is kept under: the object on its cluster. Its kind is its
 * API group and resource, as two custom resources of one group can share a
 * namespace and a name; and the same names on another cluster are another
 * object.
 */
export function yamlDraftKey(o: { cluster: string; group: string; resource: string; namespace: string; name: string }): string {
  return JSON.stringify([o.cluster, o.group, o.resource, o.namespace, o.name]);
}

export function getDraft(key: string): YamlDraft | undefined {
  return drafts.get(key);
}

export function setDraft(key: string, draft: YamlDraft): void {
  if (draft.text === draft.base) drafts.delete(key);
  else drafts.set(key, draft);
}

export function clearDraft(key: string): void {
  drafts.delete(key);
}
