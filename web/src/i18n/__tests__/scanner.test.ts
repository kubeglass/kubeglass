// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { findings } from "../../../scripts/i18n.mjs";

const scan = (code: string) => findings(ts.createSourceFile("page.tsx", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)).map((f) => f.msg);

describe("the i18n scanner", () => {
  it("finds text shown to people", () => {
    expect(scan(`export const A = () => <p>Nothing changed here</p>;`)).toEqual(["Nothing changed here"]);
  });

  it("leaves out JSX comments, and keys passed for t(), plural ones included", () => {
    expect(scan(`export const A = () => (
      <div>
        {/* The project may have namespaces the user can't read: theirs join it. */}
        <Note text="projects.scope.note" />
        <Note text="changes.objectIntro" />
      </div>
    );`)).toEqual([]);
  });
});
