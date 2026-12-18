// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
  readonly VITE_DEMO_MODE?: string;
  readonly VITE_DEMO_SCALE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface NavigatorUAData {
  platform: string;
}

interface Navigator {
  userAgentData?: NavigatorUAData;
}

// @monaco-editor/react 4.7 takes its Monaco types from this path, which
// monaco-editor's export map (0.57 and later) doesn't serve, so without this every
// Monaco type it hands out is unresolved and goes unchecked.
declare module "monaco-editor/esm/vs/editor/editor.api" {
  export * from "monaco-editor/editor";
}
