// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Marks this version's What's new as seen on a first visit, before any store saves (main.tsx imports it first). */
import { markNewsSeenOnFirstVisit } from "@/lib/whats-new";

markNewsSeenOnFirstVisit();
