# KubeGlass UI

The React and TypeScript single-page app that the KubeGlass binary embeds. It talks to the Go server over REST and WebSocket.

React 19, React Router 8, TanStack Query 5 for server data, Zustand 5 for UI state, Tailwind CSS 4, Vite 8, Vitest 5 and Playwright.

## Running it

```bash
# from the repo root, in two terminals
make dev      # Go server on :8090
make dev-ui   # this app on :3000, proxying /api and /ws to :8090
```

Or from `web/`: `npm ci && npm run dev`.

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Vite dev server |
| `npm run build` | Type-check, then build into `../internal/frontend/dist` |
| `npm run build:demo` | Demo build (sample data, no server) into `dist/demo`, for kubeglass.com/demo/ |
| `npm run typecheck` | `tsc -b` |
| `npm run lint` | ESLint, no warnings allowed, with a 4 GB heap: its type-aware rules use about 2 GB |
| `npm test` | Vitest |
| `npm run test:e2e` | Playwright |
| `npm run analyze` | Build with a bundle size report |

## Layout

```
src/
  main.tsx, Root.tsx   the router, providers, what the window shows
  AppRoutes.tsx        routes (pages/routes.ts makes each page its own chunk)
  App.tsx              the app's shell, around the page
  pages/               route components, lazy-loaded; ResourceListPage and ResourceDetailPage serve every kind, hubs/ maps hub tabs to pages
  kinds/               the kind registry: every kind's address, columns, actions and list data (useObjects)
  components/          ui/ primitives, shared/, layout/, resource-list/ (the list every kind uses), and one folder per feature
  hooks/               data hooks by area (resources/, cluster/, security/, observability/, operations/, ...)
  stores/              Zustand stores
  lib/                 API client, navigation (sidebar, hub tabs, redirects), demo data, helpers
  i18n/                t(), <Trans>, locales/*.json
  types/               shared types
```

## Conventions

- Import from `src/` with the `@/` alias.
- Use `cn()` from `@/lib/utils` to merge Tailwind classes. Design tokens are in `src/tokens.css`; there is no Tailwind config file.
- Server data goes through TanStack Query hooks, UI state through Zustand, and anything that should survive a reload or be shareable through the URL (`useSearchParam`).
- Put tests in a `__tests__/` folder next to the code. Component tests use Testing Library and `vitest-axe`.

### Text and translations

Every string a person sees comes from `src/i18n/locales/en.json` through `t("key", params)` or `<Trans>`. Keep a sentence in one message, and use `_one` / `_other` keys for counts. `node scripts/i18n.mjs scan` finds hard-coded strings and `node scripts/i18n.mjs keys` finds missing keys. The other seven locales fall back to English for any key they don't have.

### Adding a page

1. Create the component in `src/pages/`.
2. Add it to `src/lib/navigation.ts`, so the sidebar and the command palette know about it: as a tab of a hub (and in `src/pages/hubs/index.tsx`), or as an item with its page in `src/pages/routes.ts` and a route in `src/AppRoutes.tsx`.
3. If it replaces an address that has been released, add a redirect route from the old one in `src/AppRoutes.tsx`.

Kinds don't need pages: every kind the cluster serves gets the list and detail page. To give a built-in kind better columns or actions, edit `src/kinds/columns/`.

[ARCHITECTURE.md](ARCHITECTURE.md) explains navigation, the kind registry and the list and detail pages in more detail.

### Status of custom resources

The server sums up each object's status (`internal/status` in the Go code), and the UI shows that summary for every kind. Custom resources with a `Ready`, `Available`, `Healthy` or `Synced` condition are covered already; for an operator whose resources need their own rule, add it there.
