# fawry-app Workspace Rules

## Communication
- The user is not a programmer: keep explanations concise, plain English, and actionable.
- Never echo secrets, `.env` values, tokens, or password hashes in responses.

## Financial Data & Live Database Safety
- Never automatically modify or "fix" disputed/conflicting live financial records (e.g., Banque Misr or Fawry student ID conflicts) without explicit per-record approval from the user — flag them and leave the decision to staff.
- Never run `scripts/turso_setup.mjs` against the live Turso database unless explicitly resetting the admin password (`.env` contains `ADMIN_INITIAL_PASSWORD`, which overwrites `app_users.password_hash`).
- Keep Vercel serverless function count at or below 12 (prefer adding actions/RPCs to existing handlers like `api/rpc.js`).

## UI & Modern Studio Design Uniformity
- Use canonical classes and CSS custom properties from `styles.css`:
  - Inputs/selects: `.input-text`, `.input-select` (never invent `form-control`).
  - Modals: inherit `.modal`, `.modal-content` (`var(--bg-elevated)`, `var(--border-strong)`, `var(--radius-xl)`), header icon badge + `<h2>`, and `<i data-lucide="x"></i>` inside `.btn-close`.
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
- Editing `index.html`: always run `npm.cmd run sync:views` afterward to keep the 15 React view/modal/chrome files in sync.
- Testing: tests using `@vitest-environment node` must mock `../app-utils.js` (it touches `window` at top level) if they import a UI module that imports it.
- Never stage or commit `.env`, credentials, or stray files.
