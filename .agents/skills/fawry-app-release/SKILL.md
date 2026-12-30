---
name: fawry-app-release
description: >-
  Verifies, syncs React views, checks Turso schema safety, commits, and pushes
  changes in fawry-app (Windows PowerShell 5.1) to origin main for Vercel auto-deploy.
  Use when preparing to commit, push, release, or run full verification on fawry-app.
---

# fawry-app Release & Verification Runbook

## Steps

1. **Sync React views (if `index.html` was modified)**
   ```powershell
   Set-Location "f:\NU\Fawry Query\fawry-app"; npm.cmd run sync:views
   ```

2. **Run full verification suite**
   ```powershell
   Set-Location "f:\NU\Fawry Query\fawry-app"; npm.cmd run lint; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npm.cmd run sync:views:check; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npm.cmd run build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npm.cmd test
   ```
   - Confirm: ESLint exits 0, all 15 React view/modal/chrome files are in sync, `tsc --noEmit && vite build` succeeds, and all Vitest suites pass.

3. **Turso schema check (only if DB schema changed)**
   - Apply additive DDL / backfills via a one-off script piped over stdin:
     ```powershell
     @'
     import { createClient } from '@libsql/client';
     // additive CREATE TABLE IF NOT EXISTS / ALTER TABLE / guarded backfill
     '@ | node --env-file=.env --input-type=module
     ```
   - Do **not** run `scripts/turso_setup.mjs` against live Turso (it overwrites the admin password hash from `ADMIN_INITIAL_PASSWORD`).

4. **Review, commit, and push explicitly listed files**
   ```powershell
   Set-Location "f:\NU\Fawry Query\fawry-app"; git status --short --branch
   ```
   - Verify no `.env`, credentials, or stray files are present.
   - Stage only the intended files by explicit path, verify `git diff --cached --name-only`, commit with a concise imperative message, and run `git push origin main`.
   - Remind the user that Vercel auto-deploys `main` (~1 minute; hard-refresh with `Ctrl+Shift+R`).
