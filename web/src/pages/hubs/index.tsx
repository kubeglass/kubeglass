// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The tabbed pages. Their tabs are listed in lib/navigation. */
import { HubPage, type HubPanels } from "@/components/shared/HubPage";
import { MetricsSourceNote } from "@/components/shared/MetricsSourceNote";

import { HUB_PANELS, type HubId } from "./panels";

const panels = (hub: HubId): HubPanels =>
  Object.fromEntries(Object.entries(HUB_PANELS[hub]).map(([tab, panel]) => [tab, panel.Page]));

const APPS = panels("apps");
const TIMELINE = panels("timeline");
const MONITORING = panels("monitoring");
const SECURITY = panels("security");
const CLUSTERS = panels("clusters");

/** Tabs whose list is on another page: a link to one here opens that page. */
const SECURITY_MOVED = { drift: "/clusters?tab=drift", audit: "/timeline?tab=audit", findings: "/security?tab=checks" };
// Changes and events are one list now; usage is the Pods list sorted by CPU.
const TIMELINE_MOVED = { changes: "/timeline?show=changes", events: "/timeline?show=events", live: "/timeline" };
const MONITORING_MOVED = { usage: "/resources/pods?sort=-cpu" };
const APPS_MOVED = { operators: "/resources" };

export const AppsHub = () => <HubPage hubId="apps" panels={APPS} moved={APPS_MOVED} />;
export const TimelineHub = () => <HubPage hubId="timeline" panels={TIMELINE} moved={TIMELINE_MOVED} />;
export const MonitoringHub = () => <HubPage hubId="monitoring" panels={MONITORING} moved={MONITORING_MOVED} note={<MetricsSourceNote />} />;
export const SecurityHub = () => <HubPage hubId="security" panels={SECURITY} moved={SECURITY_MOVED} />;
export const ClustersHub = () => <HubPage hubId="clusters" panels={CLUSTERS} />;
