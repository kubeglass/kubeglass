// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** A start for an empty extensions file, one of each kind of entry. */
export const EXTENSIONS_EXAMPLE = `# Actions on objects: a link to open, or a command to run (with
# --local-shell) or copy. {name}, {namespace}, {context} and the other
# placeholders are filled in from the object.
actions:
  - name: Grafana
    kinds: [Deployment, StatefulSet]
    url: https://grafana.example.com/d/abc?var-namespace={namespace}&var-app={name}
  - name: Tail with stern
    kinds: [Deployment]
    command: stern -n {namespace} {name} --context {context}
    key: Shift-T

# Keys that run a command of the palette's ":".
hotkeys:
  Shift-1: ":deploy"

# Entries in the sidebar, opened in a new tab.
links:
  - label: Argo CD
    url: https://argocd.example.com/applications
    icon: git

# Cards on objects' pages: fields of the object, or a page of a site
# listed in allowedOrigins.
panels:
  - name: Ownership
    kinds: ["*"]
    fields:
      - name: Team
        path: .metadata.labels.team

# Names for the palette's ":".
aliases:
  cert: certificates.cert-manager.io
`;
