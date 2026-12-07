# PLT-59 fix 2 — cross-browser LIFF handoff

Base: PR #481 stacked head `1114da20`. Implementation and local validation only; Claude owns SQL review, migrated disposable DB suites, WebKit, and opening the PR. No commit, push, install, DB invocation, real provider call, or deployment.

## Design

- Explicit tenant invitation CTA → existing browser/CSRF-admitted flow start → flagged, brand-v3, unified channel only: mint a 32-random-byte opaque handoff and return the shared LIFF URL. The mint flow is consumed and records the original invitation/browser binding; no mint flow handle is returned. Existing response/navigation are unchanged when OFF or outside the supported lane.
- `app.plt59_liff_handoffs` is private RLS/no policies, DML grants only to service_role. HMAC-SHA256 domain is distinct from email challenges; the code is never stored or audited. Invitation lock serializes the rolling 10/hour budget and voids earlier unused codes. The consumed mint flow holds the same HMAC as an existing-table routing marker (not an ordinary SHA-256 flow handle); this locates only effective org scope before touching the new table, including mixed ON/OFF orgs. The composite invitation FK and source flow ID pin scope.
- The restored exclusive handoff selector is retained through SDK login via explicit sanitized redirectUri. Checked the pinned vendored `public/line-liff-sdk.js`: its login path copies supplied redirectUri into redirect_uri, and its primary redirect decoder handles liff.state before the secondary URL; VM checks the exact app redirect and POST. This is source/VM evidence, not a real LINE provider run. After SDK login the dedicated same-origin POST verifies LINE and atomically consumes the code; no handoff value enters cookies, panels, storage, audit or messages. The fresh LIFF browser gets existing proof and 15-minute flow recovery cookies. The original shared flow constructor and verifier produce the normal verified invite flow; acceptance, email-code, 2FA, contact, identity, pristine-account and session gates remain unchanged. Address bar is cleaned after redemption.
- Replays cannot issue a second join flow. The approved expired panel uses a 30-minute DB-clock recovery window after use/expiry. Only explicit restart with the verified subject and proof from the expired render creates a fresh flow and invalidates the prior redeemed flow and pending email challenge. Used codes cannot restart as a different subject. Already-joined same-subject replays enter ordinary scoped tenant login; dead/revoked invitations retain existing dead-link copy.
- Held for Ron: outside-LINE card and /login LINE CTA. `buildLiffHandoffUrl` in `liff-url.ts` is the seam. No new copy.

## Round 3 edge cases

An invitation that is no longer live must leave an unused handoff untouched. Home requires a recorded successful redeemed flow and the same verified subject, in addition to the existing active tenant checks. Recovery restart is denied with 403 for an in-window mismatched subject or browser/CSRF proof, and returns the dead view after the recovery deadline.

## Differences / source constraints

- Pinned migration inventory ends at `20261215090000_j32_c_deposit.sql` (not 20261216090000): `src/server/lease-rules.test.ts:381–383`. Requested new filename still sorts last. Composite scope needs an additive unique index because `supabase/migrations/20261018120000_schema.sql:237–256` has only the single-column invitation PK. Registry uses `addOnly:false` by precedent for new constraints and explicit privileges (`scripts/write-pr-migrations.mjs:37–44`); SQL itself is additive.
- Unified channel is required: `src/server/line/login-link.ts:63–73,193` and `src/server/line/entry.ts:24–30`. Legacy channel or brand/flag OFF retains original response. The opt-in CTA request adds a marker, ignored outside the lane.
- DB wall clock: consumption uses `clock_timestamp()` instead of transaction-start `now()` because the existing transaction has row-lock waits (`login-link.ts:49`); strict TTL is checked at consumption (`invite-handoff.ts:69–70`). The mint TTL uses one statement timestamp.
- Fresh proof follows `entry.ts:180–186` same-origin JSON boundary; a new cookie jar cannot supply prior CSRF. Recovery additionally pins the verified subject/browser/CSRF hashes before restart, following the proof-bound original `login-link.ts:679–698`. Foreign-subject replay has the expired panel but restart is disabled.
- Tenant membership is a current tenant contact/lease plus verified linked context, not `org_members.role='tenant'` (staff-only enum at `20261018120000_schema.sql:28`; existing bound-context predicate at `20261128120000_line_one_liff.sql:75–84`). Replay-to-home uses existing LINE login and its required factor (`login-link.ts:395`) rather than issuing a session in redemption.
- E2E bullet expecting expired **after** joined with the same subject conflicts with the explicit approved used+joined ruling. Context B redeems; context C checks expired **before** joining, presses the real enabled restart control and completes the NEW join; context D checks same-subject home after join (round 3 brief L21–25). The original OAuth/LIFF harness journeys still test their previous start contract by omitting the opt-in marker in test transport only (`e2e/plt59-line-join-webkit.spec.ts:104–122,625–688`). The new cross-context journey does not modify the request. Round 3 keeps the legacy transport rewrite for those regression journeys; the actual CTA request payload and legacy redirect are asserted in the component VM test, and the real flag-OFF server response and zero handoff rows in the disposable DB integration (round 3 brief L37–39).
- Hub product-map/spec update remains Claude's writable-lane handoff item; the approved app worktree alone is writable. Spec-Change: this document.

## Checks and Claude handoff

`node_modules` was absent in this checkout. A disposable mirror of tracked + new source files used the existing sibling PLT-59 e2e dependency tree (identical package-lock SHA-256); no dependency installation or source-worktree symlink. TypeScript syntax, bootstrap VM smoke, typecheck, and lint run in that mode. Focused unit tests use the Node tsx loader rather than tsx CLI IPC. The first mirror run had six missing-git-history failures; the retry supplied the existing Git directory read-only with optional locks disabled. Final mirror gates: `npx --no-install tsc --noEmit --incremental false` exit 0; `npm run lint` exit 0 (0 errors, 23 warnings in unchanged files); 160/160 focused unit tests across nine files (including source guard and harness isolation) pass; `git diff --check` and JS syntax checks pass. No DB suite or full unit suite run.

Claude: run new migration on the disposable template and review composite scope, routing marker, rollback, lock order, recovery and no-login properties. Run:
- `src/server/plt59-liff-handoff.integration.test.ts`
- `src/server/plt59-line-join.integration.test.ts`
- `src/server/plt59-email-code.integration.test.ts`
- `src/server/line-one-liff.integration.test.ts`
- `npm run test:e2e:plt59` (private WebKit runner; code and signing material remain synthetic/in memory; no real provider).

Real LINE SDK/provider behavior and actual DB privileges/transactions remain unverified by Codex. Hub product map, non-author review, hosted CI, release and exact-SHA approvals remain outstanding.

Round 3 local checks: TypeScript exit 0, lint exit 0 (23 existing warnings), focused entry unit file 36/36 PASS. DB and WebKit are unrun here by instruction, including all new concurrency and recovery cases. The dead-invitation regression asserts unchanged handoff state rather than attempting an unauthorized login.
