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
| `owner_receipt_confirmation_requested` | Owner | RD-08 #458, #461; MGT-120-AC9; owner-direct collection |
| `owner_receipt_confirmation_reminder` | Owner | RD-08 #461; MGT-120-AC9; one reminder after three days |

The last two names are reserved for the approved owner-direct receipt-confirmation events. There is no corresponding complete producer or dispatch path in this checkout. The three `visit_*` keys are existing copy keys. This change does not add producers or authorize new sends.

## Enforcement and durable suppression

The exported `FIRST_RELEASE_LINE_EVENTS` in `src/server/line/first-release-events.ts` is the sole list. The shared B-033 dispatcher reads the org-scoped persisted notification kind and checks the recipient persona before any reservation or fallback. Its bounded transport call checks the same pair again. B-037/B-136 rent, B-038 repair, B-039 dispatch and B-120 handoff workers also check the source kind before their own fallback and recipient-resolution branches. Webhook replies (`message` and `postback`) have no approved first-release event/recipient pair. The B-028 generic LINE adapter cannot establish that pair either. Both paths fail closed.

The additive migration `20261231213000_f14_line_event_allowlist.sql` installs service-only, org-scoped gateways because existing private outbox tables require durable terminal transitions. SQL receives the exported mapping as a parameter when processing existing queues and expiry. SQL producers continue to create the source and in-app occurrence, so sender policy changes do not erase the underlying event. The SQL gateways also close denied pending repair and handoff claims before their legacy expiry handlers can create LINE-triggered Email fallback. Existing uncertain quota reservations close with their quota hold and uncertainty retained.

| Existing outbox | Durable terminal representation |
| --- | --- |
| B-037/B-136 rent | `suppressed` with `first_release_event_denied` |
| B-038 repair | `done` / `withheld` with the F14 reason |
| B-039 vendor dispatch | `superseded` with the F14 reason |
| B-120 handoff | `suppressed` with the F14 reason, including rows that have no notification ID yet |
| B-033 shared delivery record | `skipped` (or `failed` for a prior uncertain attempt), one row per claim/channel |
| B-028 generic LINE attempt | terminal `failed` with the F14 reason, recorded once by the existing attempt-event trigger |
| Webhook | HTTP 200 for recorded events, one fixed-reason suppression log for each fresh event that would have invoked a reply renderer |

Previously queued LINE-triggered Email fallback claims also check the persisted event and recipient before provider start. Staff handoff Email uses its existing independent recipient path. Separately produced legacy B-028 notification-event Email remains governed by its own admission policy.

## Open questions

- Confirm the owner-direct receipt-confirmation producer, its canonical event identifiers, and the one-time reminder scheduling before activation. Its approved business scope is already recorded in RD-08.
- RD-08 still requires the recipients, internal organizations, time windows and scoped real-send approval. The transport in this checkout is capture-only.
- Confirm the treatment of independently produced legacy Email events if Round 53 AC14 is intended to restrict those channels in addition to the LINE paths. F14 closes newly attempted LINE sends and their fallback decisions.

## Verification

Before implementation, the first pure unit test exercised the original shared dispatcher and failed with `F14 prohibited event reached LINE transport`. This is the red-on-base expect string. After implementation the focused F14 unit file passed all 15 tests. The sandbox denied the `npx tsx` CLI IPC socket; the same single-file test was executed with `node --import tsx --test`. No DB tests, full unit suite, lint or typecheck were executed in this lane.

New pure unit test names:

- F14 a LINE send for a kind outside the first-release allowlist is refused before quota and transport
- F14 explicit approved kind/persona pairs pass and all other kinds fail closed
- F14 direct rent claim suppresses an unknown kind before fallback or transport
- F14 legacy runner rent claim suppresses an unknown kind before fallback or transport
- F14 v3 runner rent claim suppresses an unknown kind before fallback or transport
- F14 repair worker closes older pending owner events and refuses an unlisted claim before resolution
- F14 handoff worker closes handover and owner approval without rendering or Email fallback
- F14 vendor dispatch worker suppresses the source kind before selecting channel or dependency
- F14 webhook records a fresh message once and suppresses unapproved replies including replay
- F14 generic LINE adapter claim is terminal without an adapter call
- F14 source scan every LINE transport call is dominated by the central allowlist
- F14 an approved persisted tenant repair event still goes through quota and settles
- F14 expiry maintenance suppresses disallowed reservations before any LINE fallback
- F14 queued b120_handoff fallback for a denied kind is suppressed before provider start
- F14 queued line_notification fallback for a denied kind is suppressed before provider start

New integration test names (registered in `tests/lists/rls/after-base/pr-f14-line-allowlist.txt`; execution pending):

- F14 a LINE send for a kind outside the first-release allowlist is refused and durably suppressed once
- F14 generic LINE attempt becomes terminal with one suppression event and no retry
- F14 suppression gateways are service-only and use a pinned search path
- F14 aged B038 approval is closed before the SQL claim's Email expiry path
- F14 older uncertain reservation cannot create a LINE-triggered Email fallback at expiry
- F14 earlier LINE fallback Email is terminally suppressed before adapter delivery
- F14 B120 owner claim suppresses even when its notification has not been rendered

## Spec-Change receipts

All locations below refer to the original test file at this worktree's base. Decision source for each change is `decisions-1219.md`, F14 (Round 53 AC14), which narrows PLT-55-AC1 and the earlier B-038 owner event approvals. The fixture-only changes in B-033/B-034/B-035/B-036/B-039 use allowed event identifiers so that the original identity, quota and authorization assertions remain applicable.

- Spec-Change: `src/server/b028-delivery-claims.integration.test.ts:192` — Use the independently permitted Email adapter to preserve adapter-exception coverage.
- Spec-Change: `src/server/b033-line-foundation.integration.test.ts:126` — Message/postback replies have no v1 approved kind.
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
- Spec-Change: `src/server/b039-three-portal-rehearsal.integration.test.ts:203` — Unapproved webhook reply is suppressed even at full quota.
- Spec-Change: `src/server/b120-handoff.integration.test.ts:438` — Owner repair approval reaches terminal suppression with no B120 fallback Email.
- Spec-Change: `src/server/b120-handoff.integration.test.ts:439` — Owner repair approval reaches terminal suppression with no B120 fallback Email.
- Spec-Change: `src/server/b120-handoff.test.ts:100` — Use an approved tenant payment result as the provider completion fixture.
- Spec-Change: `src/server/b120-handoff.test.ts:280` — Render the approved payment-result copy and destination through the provider test.
- Spec-Change: `src/server/b120-handoff.test.ts:281` — Render the approved payment-result copy and destination through the provider test.
- Spec-Change: `src/server/b120-handoff.test.ts:282` — Render the approved payment-result copy and destination through the provider test.
- Spec-Change: `src/server/line/review-r1.test.ts:65` — Use the tenant persona for the approved ticket-status LIFF fallback test.
