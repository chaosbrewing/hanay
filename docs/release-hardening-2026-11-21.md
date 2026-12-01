# HANAY release hardening record, 2026-11-21

Follows `release-sentinel-audit-2026-11-21.md` (verdict at the time: NO-GO). This records what was fixed, how it was proved, and what is still open. It is evidence, not release authorisation; the founder's approval (audit item 12) is separate.

**Live:** web app https://hanay.today (Cloudflare Worker `hanay-web`), API https://hanay-api.vercel.app (Vercel project `hanay-api`), database Neon project `late-mud-13082559`, branch `production`.

## Changes and evidence

| Audit item | Change | Evidence |
|---|---|---|
| 1 CORS (A-004) | Exact-origin allow-list from `CORS_ALLOWED_ORIGINS` (`corsPolicy.ts`) | Live: `Origin: https://hanay.today` is echoed, `Origin: https://evil.example` gets no header. Unit tests. |
| 2 Dependencies (U-015, U-030) | `node-forge` and `decode-uri-component` pinned to patched releases in `pnpm-workspace.yaml` | `pnpm audit --prod`: 26 findings (10 high) before, 3 after. See dispositions below. |
| 5 Limits and headers (A-006) | Security headers and per-caller rate limits in the API (`security.ts`), an edge limit in the Worker, security headers on the static site (`public/_headers`) | 6 unit tests. Live: headers present on web and API; a parallel burst of 400 requests to `/api/planner` returned 161 x `429`, and the site recovered within a minute. |
| 6 CI (U-026, U-027) | `.github/workflows/ci.yml`: typecheck, unit tests, production builds, audit report, browser suites | See "CI" below. |
| 7 Isolation (U-003, U-004, A-001) | `scripts/ops/isolation-test.mjs`: two throwaway Clerk users against a local API and a Neon development branch | 13 of 13 checks pass: no cross-reads, no cross-writes, a forged `userId` in the body is ignored, stale revisions return 409, all routes need a login. Test users and rows are deleted afterwards. **API level only; a browser-level DOM check was not done.** |
| 8 Restore drill (U-023, U-025, A-018) | `scripts/ops/restore-drill.mjs`: branch, write an encrypted row, delete it, restore the branch to a timestamp, verify | PASS. The restored row decrypts to the original with the right passphrase, the ciphertext is byte-identical, a wrong passphrase is refused. The drill branches are removed. **Production was not restored; a full rollback rehearsal of the deployed client is still open.** |
| 10 Accessibility (U-009, U-010, A-025) | `tests/e2e/a11y.spec.mjs` (axe-core, WCAG 2 A/AA) on journal, planner, finances and memories in Daylight and Midnight; the landing page was scanned by hand in both themes | 8 of 8 pass, and the landing page is clean. A contrast failure seen on the Midnight landing button was a paused transition in a background tab, not a real defect. **No screen-reader or manual keyboard pass.** |
| Tests | Full run on the current code | Contract 130, web unit 132, mobile unit 41, API 62 pass. Browser suites: Journal 8, TUKLAS 8, Planner 5, Memory 15, Backup 8, Calendar 5, Release Two 5, Recurrence 4, Accessibility 8 pass. Typecheck clean across the workspace. |
| Canonical host | `www.hanay.today` redirects (301) to `hanay.today`, because Clerk is configured for the apex only | Live check. |

## Remaining advisories (production dependencies)

After the zod 4 migration all 3 remaining findings are in the Expo mobile build tooling (`artifacts/buhay-os-mobile`), none in the web app or the API.

| Package | Severity | Where | Disposition |
|---|---|---|---|
| `zod` | high | GHSA-mrhx-c7xc-m3w5 (memory exhaustion validating oversized constrained collections). **Fixed for everything that ships:** the web app and API moved to zod 4.6.7 (2026-11-21, with `@hookform/resolvers` 7.0.7). The only remaining copy is zod 3.25.76 inside Expo CLI (mobile build tooling), which pins zod 3. | **Accepted for mobile tooling only.** Not part of the web or API deploy. Revisit when mobile resumes. |
| `glob`, `minimatch` | moderate | Expo CLI build tooling in the mobile app only | **Accepted.** Not part of the web or API deploy or bundle. A major-version override could break the Expo build; revisit when mobile resumes. |

## Rate limit design

- API: 300 requests a minute per caller overall, 60 a minute for planner saves, 60 for calendar writes, 10 for starting Google sign-in. Counters are in memory, so on serverless hosting each instance counts separately.
- Worker: 120 requests a minute per visitor address to `/api/*`, using Cloudflare's rate limit binding; `/api/healthz` is exempt.
- The Worker passes the visitor's address as `x-hanay-client-ip` plus a shared secret in `x-hanay-edge-secret`. The API accepts the address only when the secret matches `HANAY_EDGE_SECRET` (and the address is a plain address). The API is also reachable directly, so without the secret check a caller could choose its own bucket. The Worker drops any `x-hanay-*` headers a visitor sends. On Vercel the API trusts one proxy hop for `req.ip`.

## Review fixes (branch `fix/review-f1-f3`)

From the foresight review of 2026-11-29:
- **F1:** `PUT /api/planner/state` accepts bodies up to 4 MB (Vercel's cap is about 4.5 MB); all other routes keep the 100 KB default. Oversized bodies get a 413 with a clear message instead of a generic error. The 4 MB parser only runs for requests that carry a Bearer token or Clerk session cookie (a cheap pre-check, not authentication); anonymous callers fall through to the 100 KB default, so they cannot make the API buffer 4 MB. The web app shows "Too large to sync · export a backup" on a 413, keeps the local encrypted copy, and stops auto-retrying until the planner gets smaller or the user presses Sync.
- **F2:** edge-secret check described above. Rollout order: set the secret in the Worker and redeploy it, then set it on Vercel and redeploy the API. Until the Vercel variable is set, callers are counted by connection address, which behind the Worker means shared buckets.
- **F3:** the unauthenticated Clerk Frontend API proxy (`/api/__clerk`) was removed. The web app uses `clerk.hanay.today` directly.
- Also added: a final error handler that returns fixed JSON and logs only the error class, so database errors (which can contain the encrypted payload and account id) are not logged.

## Automatic encryption key (no passphrase at onboarding)

New accounts no longer choose a passphrase. On first open the web app creates a random 32-byte key, keeps it in this browser's localStorage (`hanay.autokey.v1.<account id>`), and uses it exactly like a passphrase (same PBKDF2 and AES-GCM envelope, so stored data and backups are unchanged and the server still holds ciphertext only). Existing accounts and new devices still see the passphrase prompt; the automatic key is entered there as the passphrase, and Settings shows it under "Show recovery key". "Lock planner" keeps the planner locked until "Unlock on this device" is pressed.

Trade-offs to be aware of: the key sits next to the offline cache, so it protects data on the server, not on this device; clearing browser data loses the key (the cloud copy then needs the recovery key or an exported backup); and anyone with the key can read the planner. Covered by unit tests for the key store; the unlock flow itself has no browser test yet.

Review fixes (foresight review of PR #5): a failed first unlock no longer deletes a key once the local cache has been written with it; unlocking with a typed passphrase removes a stored device key that does not match the data; and after first setup a "Save your recovery key" banner (copy, download, dismiss) is shown and the browser is asked to keep storage persistent. Also fixed: the live-account habits spec now reads the device key instead of filling the passphrase form (F5; it needs real credentials, so it was not run), and the auto-unlock attempt resets on an account change so sign-out and sign-in as the same user unlocks again (F6; a transient failure on first load still falls back to the prompt until reload). Also fixed: Lock now survives a reload of the tab (a per-tab flag in sessionStorage) and the Lock and Settings copy says plainly that "Unlock on this device" reopens the planner without a password (F3); if another device sets the same new account up first, the unmatched key and its never-synced cache are dropped and the user is asked for the recovery key instead of looping on a sync error (F7); and the stale passphrase copy on the landing page, unlock screen and Settings was reworded (F8). A browser suite (`pnpm run test:e2e:vault`, stubbed sign-in and mocked API, runs the real vault hook) now covers: a new account opening on its own with ciphertext-only syncing, Lock surviving a reload, an existing account not being auto-created, a mismatched stored key surviving a silent failure and being removed after a typed unlock (F4), and the two-device conflict (F7). It does not cover the Settings banner or screens in App.tsx, and nothing here has run against real Clerk and the real API.

## Re-running the checks

```
node scripts/ops/isolation-test.mjs     # needs the Neon CLI signed in and the development env file
node scripts/ops/restore-drill.mjs      # creates and deletes a temporary Neon branch
pnpm audit --prod
```

## CI

The workflow is in `.github/workflows/ci.yml`. Run 44892101881 on commit `6aa1260` passed both jobs: typecheck, unit tests and production builds, then the browser suites (including accessibility). The dependency audit step is report-only because the zod 3 advisory stays open. One later run failed on a flaky phone-width layout check in the Memory suite (it passed on rerun with identical code); the test now waits for fonts and layout, and run 44892821041 on commit `545c1e1` passed both jobs.

## Still open

- Founder decisions and approvals (audit items 4, 11, 12): production target sign-off, a named support contact and path, the dated release approval.
- Legal and privacy review; name clearance for "Hanay".
- Live Google Calendar: credentials not provided, so it is untested and should stay off.
- Feature flags (Journal, TUKLAS, Memory, Release Two) are off in the deployed build.
- Screen-reader and manual keyboard accessibility pass.
- Browser-level two-account test on the live site; first real sign-in on hanay.today.
- Rollback rehearsal on a staging deployment.
- Content Security Policy for the web app (the API has a strict one); needs a careful allow-list for Clerk.
- Uptime and error monitoring; two-factor on Vercel, Cloudflare, GitHub, Clerk; rotating the live secrets.

## zod 4 migration (2026-11-21)

- Bumped the workspace `zod` to ^4.6.7 and `@hookform/resolvers` to ^7.0.7 (7.0.8 was blocked by the one-day minimum release age rule).
- Code changes were small: the Projects form schema moved to `src/projects-schema.ts` and now has 5 unit tests that run it through the real resolver (valid input, trimming, length limits, status values, and that error messages never repeat what was typed). The generated API schemas needed no changes.
- Evidence: typecheck clean across the workspace; unit tests contract 130, web 137, mobile 41, API 62; browser suites 66 of 66; API isolation test 13 of 13 on the zod 4 build; production builds pass.

## How production is deployed (as of 2026-11-21)

Deploys are manual and prebuilt; nothing deploys on a git push.

- **API:** `node artifacts/api-server/build-vercel.mjs`, then `vercel deploy --prebuilt --prod --yes` from the repository root (needs `vercel login`).
- **Web app and Worker:** build `artifacts/life-planner` with `PORT`, `BASE_PATH=/` and the production `VITE_CLERK_PUBLISHABLE_KEY`, then `wrangler deploy` from `artifacts/life-planner` (needs `wrangler login`).
- The Vercel project `hanay-api` was disconnected from the GitHub repository. While connected, it tried to build the whole repository on every push and failed (the project is built locally), which showed as a red "Vercel" check on pull requests. The last good deployment kept serving throughout.
- The zod 4 build was deployed to production on 2026-11-21 and checked live (landing, sign-in, `/api/healthz` 200, `/api/planner` 401, `www` redirect, security headers).
