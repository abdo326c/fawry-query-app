# Student Payments Database: guide for AI assistants

Gemini loads this file directly; Claude loads it through `CLAUDE.md`. Edit only this file.

## Communication
- The user is not a programmer: keep explanations concise, plain English, and actionable.
- Never echo secrets, `.env` values, tokens, or password hashes in responses.

## Financial Data & Live Database Safety
- Never automatically modify or "fix" disputed/conflicting live financial records (e.g., Banque Misr or Fawry student ID conflicts) without explicit per-record approval from the user — flag them and leave the decision to staff.
- Never run `scripts/turso_setup.mjs` against the live Turso database unless explicitly resetting the admin password (`.env` contains `ADMIN_INITIAL_PASSWORD`, which overwrites `app_users.password_hash`).
- Keep Vercel serverless function count at or below 12 (prefer adding actions/RPCs to existing handlers like `api/rpc.js`).

## How to work here
1. **Find before reading.** Pick the file from "Where to look", search for the method or the on-screen text, then read only that range. `app.js`, `rules.js`, `index.html`, `styles.css` and `tests/ui.test.js` are 2,000 lines or more: never load them whole.
2. **Follow the whole path before editing.** Search every caller of what you will change, on the browser and server side. Fix the cause, not only the screen where it shows.
3. **Keep the change small.** Reuse existing helpers, and leave unrelated code and formatting alone. Give a new step its own named method instead of growing a long one.
4. **Prove it.** For a bug, add a test that fails before the fix and passes after. While working, run only the matching test: `npx.cmd vitest run tests/<file>`. Run everything before a release.
5. **Report honestly.** Say what was tested, what was not, and what is still uncommitted. Do not guess: if the code does not confirm something, say so.
6. **Commit or push only when the user asks.**

## How the app fits together
- **Browser:** `index.html` holds every screen and modal. `app.js` is one `App` class; each feature file adds methods to it through a mixin (`applyXxxMixin(App)` at the end of `app.js`), so `this.loadErpExport()` may live in another file. To find a method, search the root `*.js` files for `methodName(` with your search tool (in PowerShell: `Select-String -Path *.js -Pattern "methodName\("`).
- **Server:** `supabase.js` (only the name is old) sends browser calls to `api/query.js` (tables) and `api/rpc.js` (named actions: each `case` calls its own `rpcXxx` function). Shared server code is in `api/_lib/`. The live schema is `turso/schema.sql`.
- **React** is used only for the two Banque Misr import windows, `src/components/bm/`.
- `dist/` and `vendor/` are generated. Never edit or search them.

## Where to look
| Topic | Start here |
|---|---|
| Student ID validity, links → fixes → mappings order, settlement dates | `rules.js` (`validateID`, `applyBusinessRules`, `matchTransactionToStudent`) |
| Sign-in, navigation, global search, Transactions list and filters | `app.js` |
| Bulk ID assignment, import history, Fawry duplicates | `tx-bulk-history-ui.js` |
| Fawry order and link imports | `csv-processor.js`, `handleFiles` in `app.js` |
| Dashboard totals, morning checklist | `dashboard-pivot.js` (calculations), `dashboard.js` (loading, display), `get_dashboard_*` in `api/rpc.js` |
| Month strip (days of the month, drag to choose dates) | `month-strip.js`, `rpcGetDashboardDays` in `api/rpc.js` |
| Missing Imports (checklist item, "No payments, checked") | `import-gaps-ui.js`, `api/_lib/import-gaps.js` |
| USD rates | `fx-rates.js`, `scripts/update_fx_rate.js` |
| Banque Misr: list, fixes, Auto-Match | `foreign-ui.js`, `bm-suggestions.js` |
| Banque Misr: statement parsing | `foreign-transactions.js` |
| Banque Misr: import, history, undo | `foreign-import-ui.js`, `bm-import-plan.js`, `api/_lib/bm-imports.js` |
| Mappings, Manual Fixes, Re-apply Rules | `mappings-fixes-ui.js` |
| Students, programs, levels | `students-ui.js`, `program-catalog.js`, `api/_lib/student-programs.js` |
| Auto-Matcher | `auto-matcher.js`; `automatcher.worker.js` repeats part of its matching, so change both |
| Payment Links | `payment-links-ui.js` |
| Settlement | `settlement.js` |
| ERP journal | `erp-export.js` |
| Export templates | `export-templates.js` (columns), `export-templates-ui.js` |
| Users, audit log, period lock, archive, hygiene | `admin-audit.js`, `api/rpc.js` |
| Roles and allowed columns | `api/_lib/rbac.js`, `api/_lib/auth.js`, `api/auth.js` |
| Finance A/R link, notifications | `ar-integration-ui.js`, `api/ar-*.js`, `notifications-ui.js` |
| Menus, modals, popovers; animation | `ui-chrome.js`; `motion-engine.js` |

## Easy to get wrong
- After any write that changes payments, call `this.markTransactionsChanged()`, or other screens show old data.
- After `await`, a slow load must check that it is still the newest request (see `isStale` in `dashboard.js`).
- Settled, ERP-posted and closed-month payments are locked. Keep those checks in every write path.
- Hygiene checks exist in both `api/rpc.js` and `scripts/database_hygiene.js`: change both.
- `program-catalog-data.js` must match Finance A/R's copy.
- After changing `styles.css`, raise its `?v=` in `index.html`, `sw.js` and `tests/ui.test.js`. Raise `CACHE_NAME` in `sw.js` for any browser change.

## UI & Modern Studio Design Uniformity
- Use canonical classes and CSS custom properties from `styles.css`:
  - Inputs/selects: `.input-text`, `.input-select` (never invent `form-control`).
  - Modals: inherit `.modal`, `.modal-content` (`var(--bg-elevated)`, `var(--border-strong)`, `var(--radius-xl)`), header icon badge + `<h2>`, and `<i data-lucide="x"></i>` inside `.btn-close`.
  - Money sources: `--fawry*` (gold) is only for Fawry and `--misr*` (wine) only for Banque Misr. Anything one can press is `--primary` (green).
  - Surfaces are flat: no gradients, glass, glows, or labels in capitals. Fonts are Alexandria (headings, big figures) and Cairo (text, tables); both cover Arabic.
  - Colors: use semantic theme tokens (`--primary`, `--primary-soft`, `--primary-border`, `--info-*`, `--warning-*`, `--danger-*`, `--success-*`) so both Dark and Light themes stay consistent. Never hardcode Tailwind blues/slates.
  - Icons: use Lucide icons or crisp inline SVGs rather than raw Unicode arrows/symbols (`×`, `↑`, `↓`).
- Layout & overflow guards:
  - Never squeeze long labels and wide currency totals onto one horizontal flex line inside narrow pills/buttons — stack label and monospace tabular value onto two rows with `min-width: 0`.
  - Never let `.badge { max-width: 165px }` truncate non-table badges (dashboard insights, modal headers, import preview alerts).
- DOM observers & transitions:
  - Respect `@media (prefers-reduced-motion: reduce)`.
  - Inside any `MutationObserver` watching `class` attributes, filter to specific child targets and guard `classList.add`/`remove` with `classList.contains` so callbacks can never self-trigger an infinite loop.
- Feature parity:
  - When adding or improving search inputs across ledger/catalog views, reuse `parseMultiSearchQuery` and `attachMultiPasteHandler` from `app-utils.js`.

## Shell, Testing & Git Invariants
- Windows PowerShell 5.1: use `npm.cmd` and `npx.cmd` (not `npm`/`npx`), chain with `;` and check `$LASTEXITCODE` (no `&&`/`||`). Pipe multiline Node scripts via PowerShell here-strings (`@' ... '@ | node --env-file=.env --input-type=module`).
- Testing: tests using `@vitest-environment node` must mock `../app-utils.js` (it touches `window` at top level) if they import a UI module that imports it.
- Never stage or commit `.env`, credentials, or stray files.

## Tests and release
- Main test files: `rules`, `reapply` (rules); `ui`, `ui-usability`, `app-workflows` (screens); `turso-*` (server); `bm-*` (Banque Misr); `money-erp-dashboard` (totals, ERP).
- `npm.cmd run build` must come before the full test run, because `dist-smoke` checks `dist/`.
- Browser tests on this computer: set `$env:PLAYWRIGHT_CHANNEL='msedge'`, then `npm.cmd run test:e2e`. Run them after the unit tests, not at the same time.
- Release steps: `.agents/skills/fawry-app-release/SKILL.md`. Pushing `main` updates the live app.
