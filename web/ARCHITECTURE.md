# KubeGlass UI architecture

How the web UI is organized: navigation, the kind registry, the list and detail pages every kind shares, and where their data comes from. The root [ARCHITECTURE.md](../ARCHITECTURE.md) covers the server.

## Principles

- Every kind, built-in or custom, gets the same list and detail page. There are no pages per kind.
- The server decides status. Lists, the Overview and detail pages show the server's summary of each object and translate its codes; the UI doesn't work out whether a pod is healthy.
- Each page appears in one place with one name. The sidebar, the hub tabs and the command palette read the same table.
- Addresses are shareable: the tab, the filter, the cluster and the namespace are in the URL, and every row and reference is a real link.

## Navigation

`src/lib/navigation.ts` lists every page: the sidebar sections, the tabs of each hub page, the keywords the command palette matches, and when a page or tab is shown (`visible`, from the user's capability profile and what the cluster has installed). Labels come from `navigation.items.*` and `navigation.tabs.*` in the locale files.

| Sidebar | Address | Tabs |
|---|---|---|
| Overview | `/` | |
| Applications | `/apps` | applications, map, helm, catalog, gitops, rollouts |
| Projects | `/projects` | |
| Resources | `/resources/<kind>` | drawn from the kind registry by `components/layout/KindTree.tsx` |
| Timeline | `/timeline` | changes, events and stopped containers in one list; audit |
| Monitoring | `/monitoring` | restarts, alerts, rightsizing, query |
| Security | `/security` | checks, access, certificates, vulnerabilities, images, policies |
| Clusters | `/clusters` | fleet, compare, drift, upgrade, forwards, add |
| Settings | `/settings` | pinned to the bottom of the sidebar |

A hub page (`components/shared/HubPage.tsx`) shows the visible tabs of its entry and keeps the selected one in `?tab=`. The page in each tab is mapped in `src/pages/hubs/index.tsx`. A page shown in a tab drops its own header, and views inside a tab use `?view=`.

An address no route matches shows the not-found page (the `*` route in `src/AppRoutes.tsx`). Under `/resources/`, short names, kind names and `_` for no namespace redirect to the canonical address (`src/pages/ResourcesRoute.tsx`), so `/resources/po/shop/web-1` works too. A page that moves after a release needs a redirect route from its old address, since people bookmark and share them.

`hooks/ui/useUrlScope.ts` keeps the cluster and namespace in the address (`?ctx=`, `?ns=`). When the address changes it wins; when you pick a cluster or namespace, the address follows.

## Kind registry

`src/kinds` describes every kind the cluster serves.

| File | Holds |
|---|---|
| `types.ts` | `KindDef`, `Summary`, `Row`, `Column`, `KindAction` |
| `builtin.ts` | The built-in kinds in sidebar order, their categories, short names, icons and features (logs, shell, scale, restart, port-forward, pods), and add-on kinds KubeGlass knows as well (`addon`: the VerticalPodAutoscaler) |
| `columns/` | Hand-written columns and actions for built-in kinds, by kind id (`BUILTIN_EXTRAS`) |
| `registry.ts` | `buildRegistry()`: the built-in kinds the cluster serves plus every discovered kind, and `resolve()` by id, plural, `plural.group`, kind or short name |
| `useKindRegistry.ts` | The registry for the current cluster, rebuilt when discovery changes |
| `paths.ts` | `listHref()`, `objectHref()`, `hrefFor()` and `parseResourcePath()` |
| `useObjects.ts` | A kind's list, loaded once and kept live over a watch |
| `status.ts` | Labels, colors and sort order for the server's tones, states and problem codes |

A kind's id is kubectl's resource name: the plural for core and `*.k8s.io` groups (`pods`, `ingresses`), `plural.group` for everything else (`certificates.cert-manager.io`). Discovered kinds go to Custom resources, grouped by API group, except the groups in `GROUP_CATEGORY` (Gateway API under Network, volume snapshots under Storage). Kubernetes' own less common kinds are in the registry, so the palette and `/resources` find them, but not in the sidebar.

Before discovery answers, or when it isn't allowed, the registry assumes the built-in kinds exist. An add-on kind is there only once discovery lists it, or lists its group without resources.

## Data

`useObjects(kind, { namespace, labelSelector })` is one TanStack Query entry per cluster, kind, namespace and selector:

1. It lists from `GET /api/v1/objects/{group|_core}/{version}/{resource}`, which returns the objects and a `summaries` map by UID. Kinds without hand-written columns ask for `table=1` and get the API server's printer columns and cells too.
2. It opens `/ws/watch` for the same scope. The watch starts with a `resource_watch_snapshot` and then sends events, each with the object's summary; `applySnapshot()` and `applyEvents()` update the same cache entry. While the watch is connected the list never polls (`live` is true).
3. Users limited to a list of allowed namespaces can't watch across the cluster, so their lists load per namespace, merge, and refresh every 30 seconds. So do lists whose watch has dropped.

`prefetchObjects()` fills the same entry when the pointer rests on a kind in the sidebar, so the list opens with its rows.

The Overview reads `GET /api/v1/problems` (`hooks/cluster/useProblems.ts`) and, with several contexts, `GET /api/v1/contexts/problems`. `components/problems/ProblemItem.tsx` draws one problem the same way on the Overview and an application's page.

## The list

Every list and table in the UI is one component, `src/components/data-list/DataList.tsx`: a grid with a sticky header, one-line rows, a tone stripe on rows that need attention, a floating set of row actions, optional checkboxes and panels under rows. Up to 150 rows are all in the page; past that only the rows on screen are (TanStack Virtual). Columns are grid tracks (`minmax(14rem, 2fr)`, `5rem`), so they size themselves and there is nothing to drag. `useListKeyboard.ts` gives every list the same keys: j/k and the arrows move, `g g` and `G` jump, Enter opens, Space selects, the right and left arrows open and close a row's panel, Escape backs out. When a page shows several lists, the last one on screen has the keys. `parts.tsx` holds the filter box, column picker and empty and loading states.

`src/pages/ResourceListPage.tsx` lists any kind at `/resources/<kind>`, and `src/components/resource-list/` holds its parts:

| File | Does |
|---|---|
| `ResourceList.tsx` | A kind's objects in the DataList: Name with the problem line under it, Namespace when listing all namespaces, Status when the server sends one, the kind's columns and Age, plus the hover actions. On a phone a row is the name, its state and its age |
| `listState.ts` | Filter parsing (text and label terms), matching, sorting, and the per-kind preferences in `localStorage` (sort, hidden and wide columns) |
| `useObjectActions.ts` | Logs, shell, YAML, restart and delete for any kind, plus the kind's own actions, with read-only mode applied |
| `cells.tsx` | Shared cells: name, namespace, status, age and printer cells |

The page adds the kind's own keys to `useListKeyboard` (l logs, s shell, y YAML, r restart, c copy, Ctrl-D delete). Keys act on the focused row, or on the selection for restart and delete.

Tables that aren't a kind's objects (releases, changes, findings, alerts, images) use `components/data-list/DataTable.tsx`, a DataList with its own filter, sort and columns (saved per `tableId`), export to CSV or JSON, a selection bar and a footer. Give each column a `width`; a phone shows the first column and those marked `mobile`.

To add a column or an action to a built-in kind, add it in `src/kinds/columns/<category>.tsx`. Mark columns that `kubectl get -o wide` would show as `wide`, and actions that change the cluster as `mutates`, so read-only mode hides them.

## The detail page

`src/pages/ResourceDetailPage.tsx` shows any object at `/resources/<kind>/<namespace>/<name>`, or `/resources/<kind>/<name>` for cluster-scoped kinds. `ResourcesRoute` resolves short names and `_` for no namespace to the canonical address first.

Its tabs are Overview, Logs, Shell, YAML, Events, History and, for nodes, Allocation; a tab is shown only when it applies to the kind and the user may use it. The tab is in `?tab=` and a view inside it in `?view=` (Shell's Files, YAML's Describe). `FOLDED_TABS` sends a link to a tab that is part of another one now (describe, terminal, files, metrics, troubleshoot, xray) to that tab. `components/detail/` holds the Overview cards and `ProblemBanner`, which shows the server's summary for the object and the problems of the pods it owns. Some kinds have a card of their own, with its logic in `lib/`: an autoscaler's replica range, metrics and behavior (`HpaOverview`, `lib/hpa.ts`), a disruption budget's drain check (`PdbOverview`, `lib/pdb.ts`), a quota's usage and a limit range's tables (`lib/quota.ts`), a VerticalPodAutoscaler's advice against the pods' requests (`lib/vpa.ts`) and a CRD's versions, printer columns and schema tree (`CrdOverview`, `lib/crd.ts`). `ConditionList` says what each of their conditions means.

## Other pages

- `src/pages/OverviewPage.tsx`: the home page, from the problems endpoints, the change history and cluster facts.
- `src/pages/ApplicationsPage.tsx` and `ApplicationPage.tsx`: applications built by `lib/applications.ts` from workloads, grouped by Helm release, Argo CD application or labels, at `/apps/<namespace>/<name>`.
- `src/pages/extend/FleetPage.tsx` and `components/fleet/`: Clusters › All clusters, one row per kubeconfig context from `/contexts`, `/fleet/health` and `/contexts/problems` (`fleetRows.ts`), with its own keys.
- `components/command-palette/CommandPalette.tsx`: search, `:` commands built from the registry, `@` clusters, `#` namespaces and `>` commands.

## Keyboard

`hooks/ui/useGlobalKeyboard.ts` handles the keys that work anywhere (`⌘K`, `:`, `>`, `/`, `n`, `1`–`9`, `?` and the rest). Pages with a list add their own handlers: `useListKeyboard` on every list and `useFleetKeys` on Clusters, which ignore key presses in text fields and while a modal dialog is open. The detail page has its own keys (`components/detail/detailKeys.ts`: the kind's actions, and Esc or `Backspace` back to the list), and `1`–`9` pick its tabs as on any page with tabs. Keep [the shortcuts page](https://kubeglass.com/docs/reference/shortcuts/) of the docs, in the website's repository, in step when you change a key.

## Adding a page

1. Create the component in `src/pages/`.
2. For a tab of a hub page, add the tab in `src/lib/navigation.ts` and its component in `src/pages/hubs/index.tsx`. For a page of its own, add it to `src/pages/routes.ts` (each page is its own chunk), a route in `src/AppRoutes.tsx` and an item in `navigation.ts`.
3. Add its labels to `src/i18n/locales/en.json`.
4. If it replaces an address that has been released, add a redirect route from the old one in `src/AppRoutes.tsx`.

A new kind needs no page: once the cluster serves it, it has a list and a detail page. A built-in kind gets better columns from an entry in `src/kinds/columns/`, and a better status from a rule in the server's `internal/status`.

## Checks before shipping a page

1. Every internal link is a real `<a href>` built with the helpers in `src/kinds/paths.ts` or from `navigation.ts`.
2. The page works with the keyboard, in light and dark themes, and on a narrow screen.
3. It says what to do when the user may not see the data, when nothing is installed, and when there is nothing to show.
4. New code has tests, and `npx tsc -b --noEmit`, `npx eslint src --max-warnings=0`, `npx vitest run` and `node scripts/i18n.mjs keys` pass.
