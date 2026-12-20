# F14 First-release LINE event allowlist

The December 19 legal audit decision F14 (`decisions-1219.md`, Round 53 AC14) limits outbound LINE events to tenant rent and payment results, tenant/vendor repair progress, and owner receipt confirmation. The December 13 decision in `11-decisions/DECISIONS.md` (hub #458 and #461, RD-08) and `07-brand/brand-3.0-1113/line-push-v1-strings.md` specifies the same scope. PLT-55-AC1 in `07-brand/brand-3.0-1113/stories.md` is the earlier event matrix. For the first release, the later decision takes precedence.

An unlisted event or recipient persona is suppressed before transport, recipient resolution where the queue exposes the kind, quota reservation, and LINE-triggered Email fallback. The outbox records a terminal reason `first_release_event_denied`; retries of the same claim cannot create further suppression records. In-app sources and bell rows remain available. The allowlist is independent of product and transport activation flags.

| Event kind | Recipient | Decision and story |
| --- | --- | --- |
| `rent_due` | Tenant | B-037 TEN-09, PLT-05; B-136 G4; RD-08 |
| `rent_overdue` | Tenant | B-037 TEN-09, PLT-05; B-136 G4; RD-08 |
| `payment_confirmed` | Tenant | B-037 TEN-09, PLT-05; B-120 PLT-55-AC1, TEN-53; RD-08 #461 |
| `payment_rejected` | Tenant | B-037 TEN-09, PLT-05; PLT-55-AC1, TEN-53; RD-08 #461 |
| `ticket_status` | Tenant | B-038 TEN-09, PLT-05; RD-08 repair progress. Legacy `b038_repair` notifications carry the actual kind in `payload.kind`. |
| `dispatch_assigned` | Vendor | B-039 VEN-10, PLT-05; B-120 PLT-55-AC1 |
| `dispatch_rescheduled` | Vendor | B-039 VEN-10, PLT-05; RD-08 repair progress |
| `dispatch_cancelled` | Vendor | B-039 VEN-10, PLT-05; RD-08 repair progress |
| `visit_proposed` | Tenant | PLT-55-AC1, TEN-56-AC8 (outside tenant's slots) |
| `visit_agreed_in_slots` | Tenant | PLT-55-AC1, TEN-56-AC8 |
| `visit_agreed` | Tenant | PLT-55-AC1, TEN-56-AC8 |
| `vendor_time_confirmed` | Vendor | B-120 PLT-55-AC1, VEN-30 |
| `vendor_acceptance_recorded` | Vendor | B-120 PLT-55-AC1, MGT-152-AC4 |
| `vendor_case_reopened` | Vendor | B-120 PLT-55-AC1, VEN-29-AC5 |
| `owner_receipt_confirmation_requested` | Owner | RD-08 #458, #461; MGT-120-AC9; gap2 OPR first notice when the owner-direct payment report is submitted |
| `owner_receipt_confirmation_reminder` | Owner | RD-08 #461; MGT-120-AC9; gap2 OPR one reminder 72 hours after submission |

The canonical producer for these two owner events is gap2's owner payment reminders (OPR, OPR-AC1–AC2). The CoS December 19 scope admits both pairs to F14 once gap2 is stacked: a first notice when the report is submitted and one reminder 72 hours later. Delivery still requires the `owner_payment_reminders` flag, which defaults to false, and all existing OPR delivery gates. The allowlist change requires Ron's exact-SHA GO before merge. The three `visit_*` keys are existing copy keys.

**AC14 clarification (CoS, tier 2, December 19).** The first-release allowlist restricts LINE pushes and their LINE-triggered fallback. Independently admitted legacy Email retains the existing B-028 recipient rules. Tenant `payment_reversed` and owner `repair_emergency_notice` retain mandatory legacy Email regardless of the personal PLT-55-AC5 switches, as on origin/main. Tenant `rent_manual` and `handover_published` honour the action switch, and owner `report_version_recorded` honours the result switch. In v1, `handover_published` goes by Email (including the independent B-120 Email path). Preference-suppressed legacy Email is recorded as terminal `skipped` with reason `preference`. An opted-out manual reminder claim closes at claim time, so re-enabling the switch cannot send that reminder later. Existing B-010 reminder claim ownership and B-120 handover Email admission still apply. An independent legacy event for an AC14 in-app-only kind (such as `repair_approval_requested`) remains barred from Email even when the B-120 ownership gate would release it.

## Enforcement and durable suppression

The exported `FIRST_RELEASE_LINE_EVENTS` in `src/server/line/first-release-events.ts` is the sole LINE push list. The shared B-033 dispatcher reads the org-scoped persisted notification kind and checks the recipient persona before any reservation or fallback. Its bounded transport call checks the same pair again. B-037/B-136 rent, B-038 repair, B-039 dispatch and B-120 handoff workers also check the source kind before their own fallback and recipient-resolution branches. F14 governs pushed events. B-039 AC16 remains in force: fresh, signed user-initiated message/postback events may use the Reply API even at full push quota, with no push fallback or replay. The B-028 generic LINE adapter cannot establish an approved event/recipient pair and fails closed.

The non-additive migration (Ron’s migration GO required under RULES.md rule 12) `20261231213000_f14_line_event_allowlist.sql` installs service-only, org-scoped gateways because existing private outbox tables require durable terminal transitions. SQL receives the exported mapping as a parameter for suppression and through transaction-local `app.f14_line_events` for legacy claim and expiry selection. Missing LINE policy fails closed for push selection. SQL producers continue to create the source and in-app occurrence. Suppression sweeps select at most 25 rows with `FOR UPDATE SKIP LOCKED`, try the existing B-033 advisory lock without waiting, and isolate related-row lock failures. Legacy expiry and repair claim queries independently exclude denied rows, including those left for a later batch or locked by another worker. Suppression commits separately from expiry processing, and repair performs each suppression sweep once per run. Existing uncertain quota reservations close with their quota hold and uncertainty retained.

If an individual suppression raises SQLSTATE `42501`, its partial writes roll back. The sweep logs a fixed warning with no identifiers or error detail and closes only the locked, org-scoped row it selected. A reservation becomes `expired` with uncertainty and its quota hold retained. Repair becomes `done` / `withheld`, and handoff becomes `suppressed`, both with `first_release_scope_error`. The affected row leaves subsequent suppression batches and processing continues for the other rows, including the independent legacy expiry pass. Direct suppression calls still refuse scope mismatches.

An exception in `dispatchLinePush` before the persisted event passes the allowlist check now produces `unknown` for retry when the platform is enabled. Earlier behavior could attempt an Email fallback after such an exception. Fallback after an approved event retains its existing authorization and claim checks.

| Existing outbox | Durable terminal representation |
| --- | --- |
| B-037/B-136 rent | `suppressed` with `first_release_event_denied` |
| B-038 repair | `done` / `withheld` with the F14 reason |
| B-039 vendor dispatch | `superseded` with the F14 reason |
| B-120 handoff | `suppressed` with the F14 reason for denied in-app-only claims, including rows that have no notification ID yet. Existing tenant handover can proceed through its independent Email claim. |
| B-033 shared delivery record | `skipped` (or `failed` for a prior uncertain attempt), one row per claim/channel |
| B-028 generic LINE attempt or denied event Email | terminal `failed` with the F14 reason, recorded once by the existing attempt-event trigger |
| B-028 legacy event Email suppressed by preference | terminal `skipped` with `failure_code='preference'`, recorded once by the existing attempt-event trigger |
| B-010 manual rent Email suppressed by preference | terminal `skipped` claim with `failure_code='preference'` and completion time |
| Webhook Reply API | B-039 AC16: fresh signed user-initiated events reply once, including at full push quota |

Previously queued LINE-triggered Email fallback claims also check the persisted event and recipient before provider start. Legacy B-028 notification-event Email checks the persisted event and exact recipient key before the B-120 ownership gate. It separately checks the action switch for tenant handover and the result switch for owner statement versions; reversal and emergency notices keep their original Email admission. The B-028 kind/persona test uses its own existing producer rules. B-120 tenant handover keeps its existing authorization, context and Email provider-start fence, including when LINE is enabled. Its pending Email remains eligible after closure of a previously denied LINE reservation. Manual rent reminders retain their B-010 claimant and close opted-out claims as `skipped:preference` before capture. A suppressed B-120 occurrence cannot restore eligibility for an in-app-only event. Staff Email and transactional invitation Email retain their existing admission and rendering checks. B-120 fallback requires the canonical delivery attempt and exact handoff recipient key. B-033 fallback requires the persisted contact key, including agreement with any owning source claim.

For `line_notification`, exactly one unambiguous event/recipient scope is required. If an owning outbox exists, its persisted kind, contact and persona must match the notification and the central event/persona mapping. Multiple owning rows are refused even if one would match. For an unowned legacy notification, the mapped persona must be present on the persisted contact, and only that persona is returned. A contact with both tenant and owner roles receives a `ticket_status` scope of tenant only. Missing policy or a mismatched mapped role returns no scope.

B-028's generic delivery claim carries a source label, source UUID and recipient key. Even an allowlisted label such as `rent_due` cannot establish an approved LINE recipient or substitute for the B-037/B-136 push admission. The generic LINE adapter remains denied for that label. B-028's existing independently admitted Email path retains its claim exclusivity, bounded adapter, unknown-outcome and late-completion guarantees. Cross-org and mismatched claim/notification pairs must raise SQLSTATE `42501`. Service transactions preserve that SQLSTATE in the mapped error's cause. A persisted notification must also satisfy the existing lease-context constraint for its kind.

## F14 after F15 and the visit handoff

The LINE-only runner keeps the Gate 4B cursor. Its five-argument `b120_pending_line` overload calls the original four-argument function once per page and retains admission order. The worker intersects the requested kinds with both P0.1 and F14, checks the persisted kind and persona, then checks the claim, kind and persona again before rendering. A missing vendor origin, missing recipient or failed context check rolls back the context savepoint. The discovery cursor commits separately. The regular worker alone handles independent handover Email. Even with a binding and available quota, handover produces zero LINE pushes, reservations or B-033 fallbacks.

An org with only stale repairs still needs a worker. The read-only `f14_b120_pending` probe includes that work without invoking the mutating legacy pending function. The probe returns only a stale marker for an expired row, withholding its identifiers and recipient metadata. Stale rows never enter a send page. Both workers use the private `b120_close_stale_repairs` helper to settle eligible stale repairs with `SKIP LOCKED`. The LINE-only pass is limited to its requested event kinds. A disabled personal switch takes precedence over `repair_handoff_stale`. The deadline remains the one in `b120_repair_fresh` from the visit migration.

F15's `b120_deliverable`, `b120_context`, `b129_handoff_labels`, four-argument `b120_withhold` and `b120_email_cancel` remain as defined in 207000. Allowed repair copy uses TEN-56 categories. Missing controlled copy keeps the F15 withholding reason when the category alone prevents rendering. Owner approval remains in-app, even when the English legacy Email ownership gate would release an attempt. Its template and destination can be checked without provider delivery.

## Migration classification and body comparison

The manifest keeps `20261231213000_f14_line_event_allowlist.sql` non-additive. It requires migration GO under RULES.md rule 12. The seven service gateways and private `f14_reservation_allowed` predicate retain the `f14_` inventory. The B-120 overload is service-only and its cleanup helper is private. Both use `pg_catalog, pg_temp`. The B-028 attempt, attempt-event and recipient-claim checks retain the new `skipped` outcome for preference opt-out.

Each row compares the final predecessor through 207000 with 213000. Hashes are MD5 of the exact dollar-quoted function body, including newlines. The manual claim includes the S3 bounded lock rewrite. The six replacements keep their previous search paths, ownership and service-only execution.

| Function | Last definition | Before → after | Preserved behavior and F14 change |
| --- | --- | --- | --- |
| `b033_push_expire` | 20261231188000 | `a09a281a95625a6c1dab47243edfd51d` → `fec3fdf992bd697c4ce2f91375d7c43a` | Keeps org and flag checks, preference release, B-120 fallback, B-136 terminal accounting, legacy authorization, rent deduplication and uncertain outcomes. Filters reservations before the limit and breaks deadline ties by claim. |
| `b038_repair_claim` | 20261107100000 | `0c2f692ddb88ed2f2323554bb43479be` → `18010faa0338eccae2460c023f50ffe6` | Keeps expiry, retry delay, exclusions, claim leases, SLA, supersession, authority recheck, Email and per-row failure handling. Adds the reservation filter before the limit. |
| `b038_repair_claim_line` | 20261231182000 | `fbd7f66227bca324b0df76901b2c0d89` → `7cd0be8989a2a291a0dbe9334b58dd14` | Keeps the restricted worker’s expiry indicator, retries, exclusions and leases without org-wide expiry or Email. Adds the same filter. |
| `b120_expire` | 20261124160000 | `0be4f871a6d631c1ab5d8f9f5cf155c8` → `fa0d97fe408d7989dfd65c6fe60f0562` | Keeps rollout, environment binding, authorization, unknown accounting and fallback for admitted claims. Adds the filter, a claim tie-break and a two-second lock timeout. |
| `b120_legacy_email_allowed` | 20261231200000 | `2da7d64084130322776fcfbdd3079d7e` → `415fcfca2fa4931fae0c3a586db3b03b` | Keeps LINE policy, invitation exemption, action/result switches, brand, rollout-scoped English denial, exact recipient ownership, deliverability and B-059 staff scope. Only independent tenant reversal Email bypasses the result switch. Retains `pg_catalog, pg_temp`. |
| `b028_claim_manual` | 20261031100212 + 20261107150000 | `67ec3d21982bbf587d2d5bb923114de2` → `9e4a3f6ccef751ab96864341e3bd9eac` | Keeps bounded locks, actor/session, live/sandbox, lease, invoice, prior send, party, principal, exclusion, retry and token checks. Rechecks org, closes opted-out claims once and continues to the next candidate. |

The B056 execution fingerprints match the 20261231202000 definitions of `b120_recipient_current` (`ea36b56de71e6d8ffa129c6bb6a55b7d`) and `b120_emit` (`750c83d147c5d61dab9add8019bb32c0`). Both retain `not_a_caller_grant`. The one new `'active'` literal is the reporting tenant’s lease status. Source comparisons do not verify a running catalog.

### Merge verification and Claude’s DB checklist

The AC14 owner approval tests exercise both worker orders and the English rollout. F14 blocks the event before provider start. The F15 copy test renders the real context locally and checks the amount, category, lack of free text and exact estimate version. The cancellation test uses a previously queued approval. A tenant visit exercises F15 withholding through both workers, and a tenant payment tests English ownership with sending on and off. The handover matrix checks the bell, switches, independent Email, zero LINE sends, zero reservations and zero B-033 fallbacks.

On the combined worktree, Node 22 ran 399 pure cases from the requested set plus 75 related cases. All passed, along with TypeScript and targeted ESLint. The literal `f14*.test.ts` glob also selected 13 integration cases. Their setup stopped before DB execution because a disposable database was unavailable. This checkout has `notification-event-families.integration.test.ts` only. The earlier branch receipts below describe separate runs.

Use an isolated disposable PostgreSQL cluster. Apply through 207000, compare the six catalog `md5(prosrc)` values above, then apply 213000 and compare the final values. Run `bash scripts/check-function-privileges.sh` and the full `npm run test:rls` gate. Verify the following files in the RLS results. Each name expands to `src/server/<name>.integration.test.ts`.

| Coverage | Suites |
| --- | --- |
| F14, handoff, bells and cursor | `f14-line-allowlist`, `b120-handoff`, `b120-handoff-red`, `b120-f1-bell-center`, `b120-med2-discovery`, `b120-visit-handoff`, `payment-rejected-line` |
| Legacy Email, preferences and reminders | `notification-event-families`, `notification-preferences`, `b028-delivery-claims`, `reminder-foundation` |
| LINE, fallback and portal entry | `b033-line-foundation`, `b033-line-login-link`, `b034-tenant-liff`, `b035-vendor-liff`, `b036-owner-liff`, `b037-line-rent-pushes`, `b038-line-repair-pushes`, `b038-repair-outcome`, `b039-line-dispatch-pushes`, `b039-three-portal-rehearsal`, `b137-line-recipient`, `b137-p0-runner` |
| Vendor and payment regressions | `b119-vendor-notice`, `rm-reopen`, `mgt169-bell` |
| Fingerprints, membership and locking | `b056-pause`, `b041-sa2-2-primitives`, `b041-sa2-member-status`, `s3-lock-bounds` |

## Scheduled reminder Email and PLT-55 regressions

PLT-55 amendment 2 / S8 preserves an independently queued MGT-135 Email even under effective v3. See `20-build/receipts/b120/design-review-r1.md:16` and `20-build/receipts/b120/B120-REVIEW-FIXES.md:15`. The B-028 producer does not enqueue bill Email. A pre-existing `b028_event` attempt for a scheduled bill needs the exact org, event, recipient key and linked B-010 Email claim. Tenant `rent_due` and `rent_overdue` and staff `rent_overdue` are the scheduled pairs. The tenant action switch, staff preferences and B-120 ownership check still apply. A bare kind/persona pair grants no bill Email. Manual reminders stay with B-010. A LINE denial cannot enqueue any of these attempts.

The following table records the earlier conflicts in five predecessor cases. App references use `2c238c91` with the F14 migration rewrite. Hub references use `4564130f`.

- `07-brand/brand-3.0-1113/stories.md:3904–3916,3951–3961` (PLT-55-AC8/9/14) scopes rent opt-out to the tenant identity. It gives no permission to deliver to an unverified recipient. The lock and preference sweep is in `20261231188000_notify_switch_gates.sql:335–359`.
- `07-brand/brand-3.0-1113/stories.md:1411–1421,1427–1429` (historical PLT-55-AC1/2/5/6) lists tenant handover as an action, with linked LINE first and Email on failure. `12-legal/drafts-1213/decisions-1219.md:75` (F14) excludes handover from first-release LINE. `11-decisions/DECISIONS.md:4395` and the AC14 clarification above retain independent handover Email subject to the action switch.

| Predecessor expectation | First-release rule and observed conflict |
| --- | --- |
| `src/server/b033-line-foundation.integration.test.ts:671–692` exercises PLT-55-AC8/14. While a rent attempt is locked, line 687 expects two other Email captures. | Both rows at lines 678–680 are `line_notification` fallback attempts with `contact:local`. The tenant `ticket_status` at lines 48–49 needs its real contact key. The random UUID has no notification to verify. F14 requires both a persisted kind and an exact recipient (lines 5, 52–54 above). The migration at lines 312 and 329 rejects these rows. Two processed attempts at line 686 include terminal denials. The later rent check at lines 689–692 was never reached. Preserve the lock test with two valid sources and verify both invalid attempts separately. |
| `src/server/b120-handoff.integration.test.ts:626–654` implements the historical PLT-55-AC1/2/6 channel matrix. For action on and either result setting, line 645 expects a LINE push and line 646 no Email on the LINE route. Line 654 expects a B-033 fallback record on the quota route. | The action fixture at lines 35–39 and 636 is a tenant handover. F14 excludes `handover_published` from LINE and LINE fallback (lines 3–5, 28 and 52 above). The independent B-120 Email is still eligible once. `src/server/line/handoff-pushes.ts:21–24,137–139` sends it to the Email queue before any LINE resolution or quota check. Both routes must have zero pushes and zero LINE fallback records. Keep the bell and switch assertions. |

## Open questions

- Ron’s exact-SHA GO for the OPR allowlist extension is pending.
- RD-08 still requires the recipients, internal organizations, time windows and scoped real-send approval. The transport in this checkout is capture-only.

## Earlier F14 verification

The original branch regression failed on its pre-F14 base with `F14 prohibited event reached LINE transport`.

Architect review of `9cd352cb`: the new pure regression was run before changing the delivery implementation. It failed with one Email adapter call (actual 1, expected 0). The review-round red-on-base expect string is:

```
F14 in-app-only legacy event reached Email adapter
```

Reproduction command (the test was added locally to the reviewed HEAD before editing production code):

```sh
node --import tsx --test --test-name-pattern='F14 legacy in-app-only event' src/server/f14-line-allowlist.test.ts
```

Focused verification on the modified worktree:

| Pure unit file | Result |
| --- | --- |
| `src/server/f14-line-allowlist.test.ts` | 17 passed |
| `src/server/b120-handoff.test.ts` | 30 passed |
| `src/server/b129-email-copy.test.ts` | 34 passed |
| `src/server/line/review-r1.test.ts` | 36 passed |
| `src/server/notification-delivery.test.ts` | 7 passed |
| `scripts/write-pr-migrations.test.mjs` | 3 passed (manifest generation with stubbed psql) |

The single-file test runs use `node --import tsx --test` for TypeScript. DB tests, tsc and the full unit suite were excluded by Ron’s instruction. The migration has not been applied. Independent review of the new changes is pending.

Integration tests written but awaiting DB execution:

- `f14-line-allowlist.integration.test.ts` retains the original denial, replay, expiry, Email and privilege checks.
- It adds cross-org claim and notification swaps, same-org recipient swaps, correct-recipient positive controls, and locked/overflow repair and reservation suppression batches.
- The B-120 fixture submits a real above-threshold estimate, asserts current designated-owner authorization and deliverability, tests the unrendered claim and an older queued Email, then verifies an authorized expired reservation stays pending behind a bounded locked/overflow batch.
- `b120-handoff.integration.test.ts` uses the real B-013 and B-028 producers in both worker orders and checks zero LINE and Email adapter calls, including after the legacy ownership predicate reopens.

## Spec-Change receipts

The first-round entries refer to the original test files at this worktree's pre-F14 base. Decision source for each change is `decisions-1219.md`, F14 (Round 53 AC14), which narrows PLT-55-AC1 and the earlier B-038 owner event approvals. The first-round fixture changes use known event identifiers to exercise the remaining identity, quota and authorization assertions. The architect-review amendments below restore Reply API behavior and adjust provisional-owner fixtures.

- Spec-Change: `src/server/b028-delivery-claims.integration.test.ts:192` — Use the independently permitted Email adapter to preserve adapter-exception coverage.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:234` — Owner approval is suppressed; designated recipient selection remains covered.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:235` — Owner approval is suppressed; designated recipient selection remains covered.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:248` — Owner approval is suppressed; designated recipient selection remains covered.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:249` — Owner approval is suppressed; designated recipient selection remains covered.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:261` — Emergency and superseded owner approval finish with the F14 reason without fallback.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:274` — Emergency and superseded owner approval finish with the F14 reason without fallback.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:275` — Emergency and superseded owner approval finish with the F14 reason without fallback.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:283` — Only approved tenant status advances the push count; owner versions and reminders close as suppressed.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:289` — Only approved tenant status advances the push count; owner versions and reminders close as suppressed.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:290` — Only approved tenant status advances the push count; owner versions and reminders close as suppressed.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:295` — Only approved tenant status advances the push count; owner versions and reminders close as suppressed.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:302` — Only approved tenant status advances the push count; owner versions and reminders close as suppressed.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:307` — Only approved tenant status advances the push count; owner versions and reminders close as suppressed.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:313` — Owner approval reminders suppress once on replay.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:317` — Owner approval reminders suppress once on replay.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:330` — Close the owner claim before authority fallback; only the allowed tenant claim can fall back.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:345` — Close the owner claim before authority fallback; only the allowed tenant claim can fall back.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:365` — Exercise guard failure using approved tenant repair progress.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:476` — Concurrent workers send the two tenant progress events and suppress the owner claim.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:477` — Concurrent workers send the two tenant progress events and suppress the owner claim.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:478` — Concurrent workers send the two tenant progress events and suppress the owner claim.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:479` — Concurrent workers send the two tenant progress events and suppress the owner claim.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:510` — Suppress the owner claim before the dispatch-time authority barrier; retain the tenant authority race.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:512` — Suppress the owner claim before the dispatch-time authority barrier; retain the tenant authority race.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:526` — Suppress the owner claim before the dispatch-time authority barrier; retain the tenant authority race.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:543` — Exercise queue starvation with three approved tenant progress events.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:613` — Aged owner claims close before SQL fallback; a revoked tenant retains its original fallback reason.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:616` — Aged owner claims close before SQL fallback; a revoked tenant retains its original fallback reason.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:617` — Aged owner claims close before SQL fallback; a revoked tenant retains its original fallback reason.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:618` — Aged owner claims close before SQL fallback; a revoked tenant retains its original fallback reason.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:625` — Aged owner claims close before SQL fallback; a revoked tenant retains its original fallback reason.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:626` — Aged owner claims close before SQL fallback; a revoked tenant retains its original fallback reason.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:628` — Aged owner claims close before SQL fallback; a revoked tenant retains its original fallback reason.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:643` — Exercise row-failure isolation with an approved tenant event behind the fault.
- Spec-Change: `src/server/b120-handoff.integration.test.ts:438` — Owner repair approval reaches terminal suppression with no B120 fallback Email.
- Spec-Change: `src/server/b120-handoff.integration.test.ts:439` — Owner repair approval reaches terminal suppression with no B120 fallback Email.
- Spec-Change: `src/server/line/review-r1.test.ts:65` — Use the tenant persona for the approved ticket-status LIFF fallback test.

### Architect review amendments to 9cd352cb

The following entries refer to the current worktree.

PR spec references:

- Spec-Change: `decisions-1219.md` — F14 / Round 53 AC14 and Ron’s December 19 architect-review choices.
- Spec-Change: `20-build/specs/B-039.md` — AC16, message/postback Reply API at full quota.
- Spec-Change: `07-brand/brand-3.0-1113/stories.md` — PLT-55-AC1 narrowed by F14 and RD-08.
- Spec-Change: `11-decisions/DECISIONS.md` — RD-08, hub #458 and #461; provisional owner identifiers disabled pending confirmation.

- Spec-Change: `src/server/b033-line-foundation.integration.test.ts:126` — Restore B-039 AC16; message and postback reply at full quota and replay does not repeat replies.
- Spec-Change: `src/server/b039-three-portal-rehearsal.integration.test.ts:185`, `:186`, `:190`, `:195` — Disabled owner receipt identifier, one approved tenant push; retain wrong-identity and full-quota fallback checks using approved tenant events.
- Spec-Change: `src/server/b039-three-portal-rehearsal.integration.test.ts:204` — Restore B-039 AC16 Reply API assertion.
- Spec-Change: `src/server/b039-three-portal-rehearsal.integration.test.ts:257`, `:263`, `:264` — Owner provisional event suppressed after revoke; tenant and vendor approved fallback still exercised.
- Spec-Change: `src/server/b036-owner-liff.integration.test.ts:468`, `:470`, `:471`, `:472`, `:473`, `:474` — Both owner unlink cases preserve verified Email account access while the provisional notification produces zero LINE or fallback Email calls.
- Spec-Change: `src/server/b038-line-repair-pushes.integration.test.ts:468` — Bind the trusted first-release policy on the direct claim gateway; cross-org denial assertion unchanged. Direct claim fixtures at lines 403, 464, 660 and 664 also bind the policy.
- Spec-Change: `src/server/b120-handoff.integration.test.ts:445` — Replace the single approval check with both real-producer worker orders, prove the initial authorization and legacy ownership change, assert zero adapters and terminal B-028 failure.
- Spec-Change: `src/server/notification-event-families.integration.test.ts:497`, `:516` — AC14 denies only the in-app-only `repair_approval_requested` in this legacy family suite. All five CoS-restored kinds retain their origin/main capture expectations.
- Spec-Change: `src/server/f14-line-allowlist.test.ts:47` — Keep the two provisional owner names in the disabled list and exclude them from executable policy.
- Spec-Change: `src/server/f14-line-allowlist.test.ts:180`, `:223` — Restore B-039 AC16 reply and replay assertions; central policy guards pushes, with Reply API confined to the webhook.
- Spec-Change: `src/server/f14-line-allowlist.integration.test.ts:283` — Replace the nonexistent estimate with an actual current above-threshold estimate; assert authorization and deliverability before suppression and close both previously queued Email attempts. Additional locked/overflow and scope tests provide positive and negative controls.

Fixture-only adaptations for this review: the B-033 login-link push fixture at line 547 uses tenant/vendor events, the PLT-57 mocked legacy claim at `src/server/b129-email-copy.test.ts:247` supplies persisted invitation scope, and the repair worker mocks at `src/server/line/review-r1.test.ts:52` and `:185` allow the transaction policy binding. No hub files or production settings were edited in this local worktree.

### DB proof2b follow-up at a71ceab0

- Spec-Change: `20-build/specs/B-028.md` — claim ownership and truthful terminal outcomes. Tests 18/19 at `src/server/b028-delivery-claims.integration.test.ts:265` and `:287` retain the `rent_due` source kind and exercise the independently permitted Email adapter. Four dispatches, four captures, one timed-out dispatch, terminal unknown and the unchanged late-completion event count are required. Separate F14 regressions cover a generic LINE attempt with the allowlisted label and a persisted in-app-only legacy owner Email event.
- Spec-Change: `decisions-1219.md` — F14 / Round 53 AC14. `src/server/f14-line-allowlist.integration.test.ts:73` and `:196` assert the exact SQLSTATE through `svc`'s mapped error. Test 7's positive controls also close the local rows required for the later bounded repair test. At `:230`, use an allowlisted `ticket_status` notification valid without a lease and assert the correct-contact Email can reach capture.
- Spec-Change: `docs/privacy/f14-line-allowlist.md` — F14 gateway catalog contract. `src/server/f14-line-allowlist.integration.test.ts:89` asserts each gateway's exact existing or new search-path pin and explicitly checks PUBLIC EXECUTE denial. The B-033 and B-038 catalog tests retain their original assertions. The migration restores the three inherited search paths while retaining SECURITY DEFINER, service-only grants and existing ownership via CREATE OR REPLACE.

The proof2b transcripts show SQLSTATE `42501` for the refused calls, which is wrapped under `Error.cause`, and `23514` for the lease-less payment notification. The later repair batch left four of its 27 local rows queued because test 7 stopped before suppressing its two local positive-control claims. The B-028 adapter failures report `first_release_event_denied`. Round 2 used `pg_catalog, pg_temp` in place of both inherited catalog pins.

Red-on-base expect strings for the next verification run:

| Base | Test file | Expect |
| --- | --- | --- |
| `1120aefc` or `9cd352cb` | `src/server/b028-delivery-claims.integration.test.ts` | `F14 in-app-only legacy event reached Email adapter` |
| `1120aefc` | `src/server/b028-delivery-claims.integration.test.ts` | `F14 generic rent_due label reached LINE adapter` |
| `a71ceab0` | `src/server/f14-line-allowlist.test.ts` | `F14 changed legacy gateway search_path for b033_push_expire` |

The new B-028 integration cases make the DB proof exercise the actual F14 denial paths. Their DB results are pending. The new search-path unit test reproduced the expected regression locally with the original a71ceab0 migration and passed after its in-place correction. The red-on-base script itself requires committed test bytes and was not invoked for this uncommitted local run.

Local verification for this follow-up:

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| ESLint on the three changed TypeScript test files | PASS |
| `node --import tsx --test src/server/f14-line-allowlist.test.ts` | 18 passed |
| `npm run test:unit` | All 489 files attempted. 456 passed, 32 failed on environment restrictions, one timed out. Two CI-tool files hit socket `EPERM` and 30 mounted UI files could not launch Chromium (Mach-port permission denied). The F14 file passed. |
| Isolated `vendor-receipt-pdf.test.ts` retry with the same runner timeout | 8 passed in 28 seconds |
| DB integration suites, DB red-on-base and independent reviewer pass | Pending. No DB tests run by request. |

The full unit output and isolated retry are in `.tmp/f14-proof2b-unit.out` and `.tmp/f14-proof2b-pdf-retry.out` in this worktree. HEAD remains `a71ceab0` and changes are uncommitted.

### Claude review follow-up at 803e6a11 (L1, L2, L3, L5, L6)

- Spec-Change: `decisions-1219.md` — F14 / Round 53 AC14, exact event/persona admission and durable suppression.
- Spec-Change: `docs/privacy/f14-line-allowlist.md` — scope-error isolation, exact legacy fallback persona and unambiguous outbox ownership, pre-allowlist retry behavior, B-120 expiry lock timeout and catalog privilege contract.

Existing test assertions are unchanged. The new integration cases exercise an inconsistent reservation alongside a normal suppression and an eligible expiry with a captured Email fallback, the matching repair queue's isolation, and a tenant/owner dual-role contact with zero, one and multiple source outboxes.

Red-on-base expect strings for base `803e6a11`:

| Test file | Expect | Evidence |
| --- | --- | --- |
| `src/server/f14-line-allowlist.test.ts` | `F14 scope failure aborts suppression batch: f14_suppress_expiring_pushes` | Observed red before fix, green after fix |
| `src/server/f14-line-allowlist.test.ts` | `F14 fallback scope lacks the central persona policy` | Observed red before fix, green after fix |
| `src/server/function-privileges.test.ts` | `F14 function privilege block missing` | Observed red before fix, green after fix |
| `src/server/f14-line-allowlist.integration.test.ts` | `F14 inconsistent reservation aborted the expiry batch` | DB execution pending |
| `src/server/f14-line-allowlist.integration.test.ts` | `F14 unowned fallback returned unrelated contact personas` | DB execution pending |

The three pure regressions ran directly with the reviewed production files and the newly added local tests before making the fixes. The uncommitted changes remain on `803e6a11`, so the commit-based red-on-base harness was not invoked.

| Local verification | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| ESLint on changed TypeScript files | PASS |
| `bash -n scripts/check-function-privileges.sh` | PASS |
| Focused pure tests (F14, function privileges, B-120, B-129, notification delivery, LINE source guard and migration manifest) | 147 passed |
| Full `npm run test:unit` | 489 files attempted, 457 passed, 32 failed (2 socket `EPERM` and 30 Chromium launch failures). 5,361 tests passed, 145 failed, 1 skipped. F14 20/20 and function privileges 49/49 passed. |
| DB suites and live function privilege probe | Pending, excluded by Ron's instruction |

Local logs are `.tmp/f14-nits-red.out`, `.tmp/f14-nits-focused.out`, `.tmp/f14-nits-typecheck.out`, `.tmp/f14-nits-lint.out` and `.tmp/f14-nits-unit.out`. The migration remains unmerged and unapplied. Follow-up independent review of the edited files is pending.

### CoS tier-2 Email clarification at 487de9a0

Updated PR spec references for this round:

- Spec-Change: `decisions-1219.md` — F14 / Round 53 AC14, with the December 19 CoS tier-2 ruling preserving independent legacy Email.
- Spec-Change: `07-brand/brand-3.0-1113/stories.md` — PLT-55-AC5 personal action/result switches and B-120 handover Email.
- Spec-Change: `20-build/specs/B-028.md` — preserve the existing B-010 manual reminder claim owner and the B-028 adapter's delivery semantics.
- Spec-Change: `docs/privacy/f14-line-allowlist.md` — AC14 clarification and correction to the Email scope contract.

The B-120 provider and handover copy assertions have been restored to origin/main. The prior Email-only handover-to-payment fixture and copy Spec-Change entries have been removed. The family-suite Spec-Change is limited to `repair_approval_requested`. The F14 handoff worker test now requires the independent handover Email and still suppresses owner approval before rendering. It asserts zero LINE resolver/provider calls. The original B-028 in-app-only denial tests remain in place. The manual claim appears in the F14 catalog regression with its inherited service-only EXECUTE grant and search-path pin.

Five real-producer integration cases in `src/server/notification-event-families.integration.test.ts` exercise the exact tenant/owner kind with its switch ON and OFF after admission. They assert one local Email adapter call with the switch ON, zero with it OFF, no replay, and the original manual reminder’s sole claim ownership. They use disposable data and remain pending DB verification.

Red-on-base (`487de9a0`) expect string for the five integration tests:

```
F14 legacy Email preference contract: (tenant (rent_manual|payment_reversed|handover_published)|owner (report_version_recorded|repair_emergency_notice)) switch=(true|false)
```

A pure runner regression was observed red on `487de9a0` before the implementation edits (`F14 legacy Email preference contract: tenant rent_manual`, actual 0, expected 1). It passed after the correction. The integration expect regex includes the switch value, which appears in the failure assertion rather than the test title. No DB red-on-base was executed in this run.

| Local verification | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| ESLint on the seven changed TypeScript files | PASS |
| Focused pure suites (F14, B-120, B-129, delivery, privileges and LINE review regressions) | 177 passed, including the existing AC14 denials |
| Manual claim SQL source comparison | PASS, exact origin/main body after S3 bounded locking plus the two personal-switch predicates |
| `npm run test:unit` | 489 files attempted, 457 passed, 32 failed. 5,362 tests passed, 145 failed and 1 skipped. All failing files hit two socket `EPERM` failures or 30 Chromium launch restrictions. |
| DB suites and DB red-on-base | Pending by Ron's explicit instruction. Migration unapplied. |
| Independent reviewer | Pending |

Local logs are `.tmp/f14-email-red.out`, `.tmp/f14-email-focused.out`, `.tmp/f14-email-typecheck.out`, `.tmp/f14-email-lint.out` and `.tmp/f14-email-unit.out`. HEAD remains `487de9a0` and the migration is edited in place with uncommitted local changes.

### CoS tier-2 preference split at 2e4df53d (December 19)

- Spec-Change: `decisions-1219.md` — F14 / Round 53 AC14, December 19 CoS tier-2 ruling: reversal and emergency Email remain mandatory; v1 tenant handover uses Email.
- Spec-Change: `07-brand/brand-3.0-1113/stories.md` — PLT-55-AC5 action/result preferences for manual reminders, tenant handover and owner statement versions.
- Spec-Change: `20-build/specs/B-028.md` — the existing B-010 manual Email claimant closes opted-out reminders; legacy event attempts and their immutable ledger record a terminal preference skip.
- Spec-Change: `docs/privacy/f14-line-allowlist.md` — the AC14 clarification and terminal outcome table govern the updated preference assertions in the event-family suite, the F14 scope/privilege tests, and B-028 status and label assertions.

The new real-producer tests cover both switch positions for each of the five kinds, including one Email capture for mandatory notices with the result switch OFF. Preference-suppressed claims and event attempts are terminal `skipped:preference`. The manual replay test re-enables the switch and captures the same source again, expecting zero Email and an unchanged terminal claim. The pure test derives the kind/persona contract from the B-028 producer SQL, including the bill-family exclusion.

Red-on-base expect string (base `2e4df53d`):

```
not ok [0-9]+ - F14 legacy Email preference contract
```

Three focused pure regressions failed on the original production files before implementation. The new DB regressions are written and pending DB execution.

| Local verification | Result |
| --- | --- |
| Focused pure regressions against original production files | 3 expected failures |
| Focused pure suites after the fix | 182 passed |
| `npm run typecheck` | PASS |
| ESLint on the eight changed TypeScript files | PASS |
| `npm run test:unit` | All 489 files attempted. 457 files passed; 32 files failed on the two socket restrictions and 30 Chromium launch restrictions. TAP: 5,364 pass, 145 fail, 1 skipped. |
| DB suites, DB red-on-base and live catalog verification | Excluded by Ron's instruction. Migration unapplied. |
| Independent reviewer | Pending |

### OPR allowlist extension on `6b3e60dc` (CoS December 19)

Spec-Change: `docs/privacy/f14-line-allowlist.md:23` and `docs/privacy/f14-line-allowlist.md:24` — gap2 OPR-AC1–AC2 supplies the two owner events. The following assertion references use the stacked base `6b3e60dc` line numbers.

- Spec-Change: `src/server/f14-line-allowlist.test.ts:45` — Exact approved map contains both new owner pairs.
- Spec-Change: `src/server/f14-line-allowlist.test.ts:46` — The disabled map is empty after both entries move.
- Spec-Change: `src/server/f14-line-allowlist.test.ts:50` — The two identifiers are now present in the approved map.
- Spec-Change: `src/server/f14-line-allowlist.test.ts:51` — The owner persona passes for both identifiers via the existing approved-pair loop, which still checks refusals for other personas.
- Spec-Change: `src/server/f14-line-allowlist.test.ts:544` — The expiry policy passed to SQL contains both owner pairs.
- Spec-Change: `src/server/line/push-runner.test.ts:106` and `src/server/line/push-runner.test.ts:107` — Both stages reach context authorization after isolated discovery. The fixture suppresses them without reserving or sending, and hold reconciliation still runs first.
- Spec-Change: `src/server/owner-payment-reminders.test.ts:61` — Direct push admits both OPR kinds; separate refusal coverage retains the wrong-persona and unlisted cases.
- Spec-Change: `src/server/owner-payment-reminders.test.ts:62` — Prepared push admits both OPR kinds; separate refusal coverage retains the wrong-persona and unlisted cases.
- Spec-Change: `src/server/owner-payment-reminders.test.ts:64` — Four captured calls for the two admitted kinds across both final-guard routes; zero calls for denied kinds.
- Spec-Change: `src/server/owner-payment-reminder-send.integration.test.ts:238` — Each stage still claims once and now also sends once through the real policy.
- Spec-Change: `src/server/owner-payment-reminder-send.integration.test.ts:241` — Each admitted stage reaches completed.
- Spec-Change: `src/server/owner-payment-reminder-send.integration.test.ts:242` — The captured acceptance settles as delivered.
- Spec-Change: `src/server/owner-payment-reminder-send.integration.test.ts:243` — An accepted stage releases its hold on settlement.
- Spec-Change: `src/server/owner-payment-reminder-send.integration.test.ts:247` — Both due stages reach exact owner resolution.
- Spec-Change: `src/server/owner-payment-reminder-send.integration.test.ts:248` — One captured send per admitted stage.
- Spec-Change: `src/server/owner-payment-reminder-send.integration.test.ts:249` — Both accepted pushes count toward channel quota; no reservation remains.
- Spec-Change: `src/server/owner-payment-reminder-send.integration.test.ts:250` — Both accepted pushes count toward the org budget; no reservation remains.
- Spec-Change: `src/server/b036-owner-liff.integration.test.ts:468` — The synthetic shared-dispatch owner event passes F14, then the unlink guard routes it to Email with zero LINE calls.
- Spec-Change: `src/server/b036-owner-liff.integration.test.ts:470` and `src/server/b036-owner-liff.integration.test.ts:471` — One captured fallback attempt on the first worker pass and zero on replay.
- Spec-Change: `src/server/b036-owner-liff.integration.test.ts:472` — Exactly one captured fallback Email for the synthetic notification.
- Spec-Change: `src/server/b036-owner-liff.integration.test.ts:473` — Replaying the shared claim returns skipped after unlink.
- Spec-Change: `src/server/b036-owner-liff.integration.test.ts:474` — Exactly one durable B-033 fallback claim.
- Spec-Change: `src/server/b039-three-portal-rehearsal.integration.test.ts:185` — The synthetic owner event is admitted for its matching recipient.
- Spec-Change: `src/server/b039-three-portal-rehearsal.integration.test.ts:186` — Capture both tenant and owner pushes with their respective retry keys.
- Spec-Change: `src/server/b039-three-portal-rehearsal.integration.test.ts:190` — Wrong-identity push remains skipped with the two previously accepted captures.
- Spec-Change: `src/server/b039-three-portal-rehearsal.integration.test.ts:195` — Full-quota push remains skipped with the two previously accepted captures.
- Spec-Change: `src/server/b039-three-portal-rehearsal.integration.test.ts:257` — The synthetic owner event after revoke is skipped by the LINE identity guard.
- Spec-Change: `src/server/b039-three-portal-rehearsal.integration.test.ts:264` — The admitted shared-dispatch owner fixture receives the same captured fallback as the tenant and vendor fixtures.

The OPR tests now use the actual policy instead of the hypothetical-admission fixture. OPR uses its private quota hold and the two-stage delivery test still checks zero fallback. The new flag-OFF test advances both stages to due, disables `owner_payment_reminders`, and checks zero claims, recipient resolutions or transport calls, with unchanged stage, quota and Email snapshots.

The SQL in `20261231213000_f14_line_event_allowlist.sql` consumes `p_allowed` and the bound `app.f14_line_events` setting. `20261231216000_owner_payment_reminder_send.sql` has no duplicate event map. No migration or manifest change is required.

Local verification with Node 22.22.0: three focused admission tests failed on the original map, then all 349 requested pure tests passed. The literal requested globs also selected three DB suites, which stopped during the disposable-database guard (13 F14 hook failures and two OPR suite-load failures). TypeScript and targeted ESLint passed. DB verification and independent review are pending. Ron's exact-SHA GO is required before merge.

Claude's targeted DB suites (under `src/server/`, all ending `.integration.test.ts`) are `owner-payment-reminders`, `owner-payment-reminder-send`, `f14-line-allowlist`, `b036-owner-liff`, `b039-three-portal-rehearsal`, `b033-line-foundation`, `b028-delivery-claims`, `b137-p0-runner`, `b137-line-recipient` and `notification-preferences`. Use a disposable database migrated through 216000 and run the full RLS gate before merge.
