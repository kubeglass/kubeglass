// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A sentence with command-line flags in it (--profile=restricted,
 * --target), each flag kept on one line: a browser may break a line at a
 * hyphen, which leaves "--" at the end of one line and "profile" at the
 * start of the next. Words with a hyphen inside (pod-security) are left
 * to break as words do.
 */
import { Fragment } from "react";

/**
 * A flag: one or two hyphens not inside a word, a name, and an optional
 * value, all ASCII, so that text in Japanese or Chinese around it (with no
 * spaces) isn't taken in. A value ends before a period or comma.
 */
const FLAG = /((?<![A-Za-z0-9_-])--?[a-z][\w-]*(?:=[\w./:@$-]*[\w/$])?)/gi;

export function KeepFlags({ text }: { text: string }) {
  return text.split(FLAG).map((part, i) => (i % 2 ? <span key={i} className="whitespace-nowrap">{part}</span> : <Fragment key={i}>{part}</Fragment>));
}
