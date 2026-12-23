# Gate b · LINE pending drain r5 · A–D and X

For one independently approved Brand 3 test org, retire idle B-136 claims and B-120 LINE handoffs and settle stranded attempts. PLT-55, TEN-56, G4 and F14 still govern delivery. No UI, recipient lookup, send, fallback creation, Email enqueue, quota release, flag change, history deletion or org-wide expiry. Preserve independent Email, bells and preferences. A clean readout grants no sending authority.

## Review edge cases

- **PLT-55 H3 stale dispatch.** A cancelled notice must fail reservation even with a live transaction deadline and a successful old recipient check. The dispatcher must leave both quota counters, the suppressed owner and Email unchanged. Neither pending scan may rediscover the claim.
- **PLT-55 / G4 manual exits.** Readout blockers and blocked settle rows use `operator_send_incident` for settlement despite operator suppression, otherwise `accepted_rent_conflict` for suppressed v3 rent with settled LINE quota, including a failed delivery. Preserve all evidence.
- **G4 missed mark.** Given a claimed rent with no reservation, when the separate `b037_mark` transaction loses its gate, settle only if the same org, claim, notice, contact and channel have a skipped, uncounted LINE delivery and a matching independent decision with the Email evidence below. Preserve the refusal and close the owner as `suppressed / operator_settle`. Idle drain must refuse.
- **PLT-55 in-flight success.** Given a pending handoff, a concurrent sweep can suppress or withhold it after dispatch. On confirmed settlement and corresponding sent LINE evidence, `b120_sent` records sent and clears the stale reason. Settle can repair a missed mark after the deadline. Neither path restores pending. Both LINE hooks require the exact pending owner under dispatcher lock 33. Shared authorization still serves admitted Email. Never correct an operator suppression.
- **G4 second prepare.** Payment can make `b037_prepare` cancel the notice, suppress the owner and fail the delivery before the original dispatcher exits. Accept cancellation only for already suppressed v3 rent. Expire a stranded hold after the deadline, preserving owner, failure, notice and counters.
- **PLT-55 H1 late Email.** A rejection or expiry with no address can later take `b120_email(...,'line_unavailable')` directly. Require a released or expired reservation, no fallback row or reservation Email pointer and the exact owner-linked B-028 Email attempt for this org, recipient and recipient key. Fail only the leftover queued LINE delivery. Retain the Email and count it separately. Partial links or mismatches block.
- **PLT-55 H2 uncertainty.** After the earlier B-033 deadline, expire dispatching/unknown with `has_unknown`, clear the token, retain both counters, suppress an open owner and fail the queued delivery. Preserve a prior expiry with `has_unknown=true`. Only a definitive rejection releases the hold and requires `has_unknown=false`. Do not re-evaluate current send eligibility or invent success from age.

- **PLT-77-AC3 cancelled join.** `app.plt77_drop_notices` (20261231235402) ends the owner row, cancels the notice and marks the queued LINE delivery `skipped / join_cancelled`, but leaves a dispatching or unknown reservation alone. For a handoff, `b033_push_expire` never closes that reservation, because the recipient is no longer authorized. After the deadline, settle expires the reservation only. An attempt that had already expired is terminal with this delivery evidence; the Email that belonged to it was stopped by the same cancellation. An acceptance that arrives after the cancellation stays a conflict for a person.

## Operator contract

1. **Apply the migration** `20261231235625_line_pending_drain.sql` from the approved manifest. Verify both predecessor pins, service ACLs and catalog. Keep both global switches closed and pause producers, cron, manual dispatchers and the report-time kick. No drain yet.
2. **Deploy the Worker** with both pending-claim hooks. Verify the approved version at 100% across routes and scheduled entry points, including any manual runner. Keep old versions and queued retries from starting more work.
3. [ ] **Old Workers are gone.** Confirm old invocations have ended. Retain the cutover time and version IDs. Reconcile the complete invocation log by version and invocation ID against terminal outcomes, including deferred work. Check manual job completion and outstanding retries and check that no pre-cutover dispatcher transaction remains. If the records are sampled or incomplete, require a proven upper bound for the full invocation and all deferred work measured from the last possible old start, plus confirmation there is no old transaction. Otherwise stop. Ten seconds bounds transport only. Record the proof with the run outside the repo. Choose quiet start after shutdown and all gate changes.
4. **Then drain.** Pin target, org, run UUID and quiet start. Bind `app.active_org_id` transaction-locally for every call. In a REPEATABLE READ READ ONLY transaction run `app.line_pending_readout(org, quiet)` over the entire org roster. Check all seven lanes, raw counts, source hazards and brand. Require zero unattributed evidence and empty deferred lanes. Recheck after changes and in a new snapshot after the last commit. `clear` covers database evidence only. `worker_verification` is always external. SQL cannot see Worker versions, queued retries, or whether old invocations ended.
5. Preview `app.line_drain_v3_rent`, `app.line_drain_handoff` or `app.line_settle_uncertain` with (org, run, quiet, refs default NULL, dry_run default true, approved_digest default NULL). First page lists actionable work first then stable reference, at most 100 with full total. Repeat after each batch. Explicit lists contain 1–100 distinct references.
6. Apply one approved reference and digest per short READ COMMITTED transaction. Before the call use `SET LOCAL statement_timeout='30s'` and bind `SELECT set_config('app.line_drain_verified_run', $1::uuid::text, true)` with the verified run UUID. This records operator acknowledgment in the transaction. It cannot prove the external facts. Errors roll back the item. Stop on a missing check, changed plan, open gate or renewed activity. Repeat verification and preview with a fresh boundary.
7. Apply locks both `line_push` and `owner_payment_reminders` and requires JSON false since at least the verified boundary, 5 minutes to 24 hours ago. Keep Brand 3 on. Lock rent parents before claim as in b037_prepare, take advisory 33 before handoff and reservation, lock companions without waiting, reclassify and compare the approval. Require finite attempts strictly before quiet, or no attempt. Never settle a live dispatch.
8. References use `sha256/` plus hex SHA-256 of UTF-8 org/table/row with schema-qualified tables. Bind approval separately to operation, org, run, quiet and state. Each change appends one minimal service audit with run, lane, hashed reference, statuses and changed columns. Replays, refusals and previews write nothing. Retain protected receipts outside the repo.

### Why old Workers matter

An old Worker resolves the handoff while the gate is open. The gate closes. The Worker runs `BEGIN` before `greatest(created_at, scheduled_for) + 5 minutes` and stalls before the dispatcher's first context query acquires the settings lock. The drain suppresses the owner and cancels its notice in one commit. After reopening, READ COMMITTED sees the open gate and the old recipient-only authorization can still pass. Transaction `now()` is frozen at BEGIN, even after the quiet interval.

Current hooks require a pending owner under lock 33. For every Worker, `b033_push_reserve` checks cancellation under that lock before replay or quota changes. A cancelled notice raises the existing `Notification unavailable` (22023). The dispatcher rolls back and checks the handoff fallback once with `line_guard`. The suppressed owner cannot yield Email context, so the gateway returns `disabled` and neither pending scan retries it. An existing reservation blocks idle drain. Handoff `operator_settle` retains a released or expired reservation that cannot restart. Treat `operator_send_incident` as a send despite operator suppression. Stop dispatch and obtain an audited correction.

## Rollback

Stop applies, keep gates closed and retain the audit receipts. Disable maintenance access in a reviewed forward migration before reverting the Worker. Restore the exact old `app.b120_sent(uuid,uuid)` body from `20261124160000_b120_handoff_notifications.sql` using CREATE OR REPLACE, preserving the pinned search path and service-only ACL. Verify predecessor prosrc md5 `7863eec3ce4b7a39f38d4979b0b99fa3`. Retain the B-033 cancellation guard across Worker rollback. Keep the LINE authorization function while any new Worker can call it. Applied drains and settlements cannot be undone. Never reset owners, requeue notices, refund retained quota or replay sends. Reconcile receipts and repeat rollout verification before any separately approved reopening.

## Reachable combinations

Read each tuple as **(owner status, B-033 reservation status, LINE delivery status, notice status)**. A dash means the row is absent. These are committed states, including crash boundaries and retained history. A queued envelope alone does not make a terminal owner sendable. The dispatcher commits reserve, start and the queued delivery together, then commits settlement and the sent delivery together. The owner mark is separate. The current dispatcher writes `sent`; the reader also recognizes `delivered` and `read` with the same sent evidence. Neither is a separate transition in these producers.

**Drain** means suppress the idle owner and cancel its exclusive queued notice if present. **Settle** means preview and apply only after shutdown and the earlier reservation deadline, if any. It preserves terminal failure evidence and Email. **Terminal** means count as closed, leave untouched. A terminal owner with a queued delivery or a live reservation still needs the indicated exit. Every row assumes correct lineage, timestamps, links and quota evidence.

### G4 · v3 rent

Sources are `b136_claim_line`, `b037_prepare` and `b037_push_fallback` (20261231188000), `b037_resolve/mark` (20261203120000), `quota.ts`, F14 expiry (20261231213000) and this migration.

**Independent Email evidence.** `b037_email_owner` (20261107090000) returns the unique B-010 `b028_recipient_claims.id` for the org, event, contact and Email channel, or NULL. It ignores claim state (`queued`, `claimed`, `captured`, `failed`, `skipped`). The provider attempt has a separate ID. Verify the same event, invoice, kind, contact and principal against the LINE-planned B-136 admission. For a linked decision require `email_planned` and its unique `b028_delivery_attempts` row keyed by org, `b136_rent`, admission ID, `tenant:<contact>` and `email`. Attempt status is independent of LINE. Never run Email eligibility, change either row or include that attempt in LINE or fallback counts.

- A refusal before reserve records `rent_independent=true` and the recipient claim ID. A released rejection also requires that exact ID on the reservation. LINE-only admission with no recipient claim or attempt uses NULL. A completed `b037_mark` copies the decision to the fallback owner as `b010_claim` when linked. A missed mark leaves the owner pointers empty.
- B-136 expiry in `b033_push_expire` writes a NULL decision link and clears the reservation pointer even with planned Email. Suppression or operator expiry can leave no decision at all. Never accept a linked expiry, a partial chain, an attempt ID in a claim slot or a LINE-created Email. Block conflicts even on replay.

| Combination | How it arises | Exit |
|---|---|---|
| `(-, -, -, -)` | Admission before LINE claim | Wait through the local day for unsuppressed LINE work. Email-only and suppressed admissions need no LINE action. |
| `(claimed, -, -, queued)` | New claim, missing recipient, or stop before reservation | Drain |
| `(claimed, -, skipped, queued)` | Independent guard, budget, quota, link or pre-start deadline refusal before mark | Settle matching decision only |
| `(claimed, dispatching, queued, queued)` | Start committed, provider outstanding or worker lost | Settle to expired, failed and suppressed |
| `(claimed, unknown, queued, queued)` | Timeout or lost dispatch ownership | Settle to expired, failed and suppressed |
| `(claimed, released, failed, queued)` | Definitive rejection before mark | Settle, retain independent decision |
| `(claimed, expired, failed, queued)` | B-033 expiry before mark | Settle, retain duplicate-risk evidence |
| `(claimed, settled, sent, queued)` | Provider accepted before mark | Settle to sent |
| `(sent, settled, sent, queued)` | Successful mark or repair | Terminal |
| `(fallback, -, skipped, queued)` | No channel at prepare or refusal resolved by mark | Terminal if unlinked or verified above. An owner-only Email pointer without an independent decision needs review. |
| `(fallback, released, failed, queued)` | Rejection resolved by mark | Terminal |
| `(fallback, expired, failed, queued)` | Expiry resolved by mark | Terminal |
| `(suppressed, -, -, cancelled)` | Ineligible prepare or idle drain | Terminal |
| `(suppressed, -, -, queued)` | Preference refusal outside prepare | Terminal |
| `(suppressed, -, skipped, queued)` | Missed refusal closed by settle | Terminal |
| `(suppressed, -, skipped, cancelled)` | F14 denial with a notice and no attempt | Terminal |
| `(suppressed, dispatching, queued, queued)` | Preference denial during a parallel decision | Settle, retain suppression |
| `(suppressed, unknown, queued, queued)` | Preference denial with uncertainty | Settle, retain suppression |
| `(suppressed, released, queued, queued)` | Opt-out at provider rejection releases the hold | Settle queued delivery |
| `(suppressed, expired, queued, queued)` | Opt-out at expiry leaves the delivery queued | Settle queued delivery |
| `(suppressed, released, failed, queued)` | Settle after rejection | Terminal |
| `(suppressed, expired, failed, queued)` | Expiry on suppressed claim or operator settlement | Terminal with verified failure |
| `(suppressed, dispatching, failed, cancelled)` | Second prepare sees payment during provider call | Settle to expired, keep `line_unknown_suppressed` |
| `(suppressed, unknown, failed, cancelled)` | Original worker times out after cancellation | Settle to expired |
| `(suppressed, expired, failed, cancelled)` | Cancellation of unknown, F14 denial, expiry or settle | Terminal with verified failure |
| `(suppressed, released, failed, cancelled)` | Preference release after paid cancellation | Terminal |
| `(suppressed, dispatching, queued, cancelled)` | Cancellation between rent recheck and reservation commit | Settle to expired and failed |
| `(suppressed, unknown, queued, cancelled)` | That dispatch times out | Settle to expired and failed |
| `(suppressed, released, queued, cancelled)` | That dispatch loses preference at rejection | Settle delivery |
| `(suppressed, expired, queued, cancelled)` | Preference expiry after that dispatch | Settle delivery |
| `(suppressed, settled, failed, cancelled)` | Payment fails the delivery, then provider acceptance settles the reservation. The dispatcher can update only queued deliveries. | **None automatically.** Conflict. Preserve both records and request audited reconciliation. |
| `(suppressed, settled, sent, cancelled)` | Cancellation wins before the reservation becomes visible, then acceptance commits | **None automatically.** Conflict. Escalate as accepted rent, never resend. |
| `(suppressed, settled, sent, queued)` | A competing preference refusal suppresses before acceptance or the rent mark | **None automatically.** Same rent conflict. |
| `(suppressed, {dispatching,unknown}, skipped, cancelled)` | Join cancelled while LINE owed an answer (`join_cancelled`) | Settle to expired, keep the skipped delivery |
| `(suppressed, expired, skipped, cancelled)` | That settlement, or a join cancelled after expiry | Terminal |

One `accepted_rent_conflict` keeps `clear` false for the entire org until a person corrects it. The manager's B-136 status reads settled quota as LINE acceptance (20261231189000). Keep the gate closed, compare reservation completion, provider receipt and cancellation times under restricted access and obtain a separately reviewed correction. Never manufacture a delivery or discard acceptance.

### PLT-55 · handoff

Sources are `b120_context/withhold` (20261231207000), `b120_email` (20261124160000), `b120_push_fallback` (20261231188000), F14 sweeps and expiry, `handoff-pushes.ts`, `quota.ts` and this migration. Staff and tenant handover rows are Email-only. Leave their pending rows to the Email lane. They never own a LINE reservation.

| Combination | How it arises | Exit |
|---|---|---|
| `(pending, -, -, -)` | Admission before context | Drain if unattempted. If context stopped after touching attempt time but before notice creation, verify lineage and finish the normal context/withhold decision under separate approval. |
| `(pending, -, -, queued)` | Context committed, no LINE decision, or guard refusal without Email | Drain |
| `(suppressed, -, -, -)` | Stale or preference sweep, F14 denial or idle drain before context | Terminal |
| `(withheld, -, -, -)` | Context unavailable before notice creation | Terminal |
| `(suppressed, -, -, queued)` | Sweep after context | Terminal |
| `(withheld, -, -, queued)` | Copy or context withheld after notice creation | Terminal |
| `(suppressed, -, -, cancelled)` | Idle drain with notice | Terminal |
| `(suppressed, -, skipped, cancelled)` | F14 denies a materialized notice | Terminal |
| `(email, -, -, queued)` | Direct Email or guard refusal with Email before reservation | Terminal for LINE |
| `(pending, dispatching, queued, queued)` | Dispatch started | Settle to expired, failed and suppressed |
| `(pending, unknown, queued, queued)` | Timeout | Settle to expired, failed and suppressed |
| `(pending, released, queued, queued)` | Rejection without usable Email | Settle delivery and owner |
| `(pending, expired, queued, queued)` | Expiry without usable Email or opt-out during expiry | Settle delivery and owner |
| `(pending, settled, sent, queued)` | Acceptance before owner mark | Mark or settle to sent |
| `(suppressed, dispatching, queued, queued)` | Stale or preference sweep during provider call | Settle if stranded |
| `(withheld, dispatching, queued, queued)` | Concurrent context/copy denial during call | Settle if stranded |
| `(suppressed, unknown, queued, queued)` | Sweep and timeout overlap | Settle without retry |
| `(withheld, unknown, queued, queued)` | Withhold and timeout overlap | Settle without retry |
| `(suppressed, released, queued, queued)` | Sweep or opt-out at rejection | Settle delivery |
| `(withheld, released, queued, queued)` | Withhold around rejection | Settle delivery |
| `(suppressed, expired, queued, queued)` | Sweep and expiry, no fallback | Settle delivery |
| `(withheld, expired, queued, queued)` | Withhold and expiry, no fallback | Settle delivery |
| `(suppressed, settled, sent, queued)` | Acceptance races stale or opt-out sweep | Mark or settle to sent, except operator reasons |
| `(withheld, settled, sent, queued)` | Acceptance races withhold | Mark or settle to sent, except operator reasons |
| `(sent, settled, sent, queued)` | Successful mark or correction | Terminal |
| `(email, released, queued, queued)` | Rejection with fallback or late direct Email | Settle delivery with traced Email |
| `(email, expired, queued, queued)` | Expiry with fallback or late direct Email | Settle delivery with traced Email |
| `(email, released, failed, queued)` | H1 settlement after rejection | Terminal for LINE |
| `(email, expired, failed, queued)` | H1 settlement after expiry | Terminal for LINE with traced Email |
| `(suppressed, released, failed, queued)` | Settle after rejection | Terminal |
| `(withheld, released, failed, queued)` | Settle after rejection with withheld owner | Terminal |
| `(suppressed, expired, failed, queued)` | Settle with pending or suppressed owner | Terminal with verified failure |
| `(withheld, expired, failed, queued)` | Settle with withheld owner | Terminal with verified failure |
| `(suppressed, expired, failed, cancelled)` | F14 closes an out-of-policy attempt | Terminal with matching denial |
| `(suppressed, {dispatching,unknown}, skipped, cancelled)` | Join cancelled while LINE owed an answer (`join_cancelled`) | Settle to expired, keep the skipped delivery |
| `(suppressed, expired, skipped, cancelled)` | That settlement, or a join cancelled after expiry | Terminal |
| `(suppressed, settled, skipped, cancelled)` | LINE accepted after the join was cancelled | **None automatically.** Conflict. Never resend. |

### Other lanes, transitional states and exceptions

These rows use braces for alternatives in one position. Each alternative has the stated exit. Shared dispatch ownership is in 20261107000000, repair in 20261107100000 and 20261231182000, vendor dispatch in 20261107105000. The five deferred lanes must have zero gate-pending items before applying. Escalate stored work to the owning lane for separately approved reconciliation. This maintenance never runs those producers.

| Combination | How it arises | Exit |
|---|---|---|
| `({claimed,pending}, reserved, -, queued)` | B-033 reserve before start, visible inside the decision transaction or with a split caller | Wait for that transaction. A durable reserved row blocks. Verify counters and arrange B-033 reconciliation. |
| `({claimed,pending}, dispatching, -, queued)` | Start before delivery insert in that transaction | Commit publishes queued or rollback restores prior state. Investigate any durable partial transaction. |
| `({claimed,pending}, settled, queued, queued)` | Settle before sent upsert in the same transaction | Commit publishes sent or rollback restores dispatching. Refuse a durable mismatch. |
| `(claimed, released, queued, queued)` | Rent rejection between release and fallback recording within one transaction | Commit publishes failed, or rollback restores dispatching. |
| Handoff, not `join_cancelled`: `(suppressed, {dispatching,unknown,released,expired}, queued, cancelled)`, `(suppressed, settled, sent, cancelled)` | Evidence of a guard failure. The old recipient-only check cannot bypass the new cancellation guard | Incident. Keep the operator mark, investigate the invocation and reconcile separately. No automatic exit. |
| Handoff `(email, {dispatching,unknown}, queued, queued)`, `(email, settled, sent, queued)` | An old invocation with resolved context starts after direct Email admission | Incident. Do not treat a live hold or success as a late Email failure. No automatic exit. |
| `(-, -, -, -)` | Unclaimed legacy source or discoverable repair | Exclude only with same-snapshot effective v3 and legacy denial, else wait for age-out. Repair history is capped at 24 hours and restarts after a 15-minute gap. |
| Legacy rent `(claimed, -, {-,skipped}, queued)`, `(claimed, {dispatching,unknown}, queued, queued)`, `(claimed, settled, sent, queued)`, `(claimed, {released,expired}, failed, queued)` | Same B-037 phases as G4, with legacy Email ownership | Deferred. Verify the B-010 or B-028 owner before resolving under legacy rules. |
| Legacy rent `(sent, settled, sent, queued)`, `(fallback, -, skipped, queued)`, `(fallback, {released,expired}, failed, queued)`, suppressed combinations as in G4 | Legacy mark, prepare, preference or expiry | Terminal with matching evidence. Escalate open holds, queued deliveries and conflicts. |
| Repair `({queued,claimed,done}, -, {-,skipped}, queued)` | Admission, lease, requeue, missing recipient, no channel, fallback or supersession | Require done and completed evidence, otherwise reconcile lease and source. |
| Repair `({queued,claimed,done}, {dispatching,unknown}, queued, queued)`, `({queued,claimed,done}, settled, sent, queued)`, `({queued,claimed,done}, {released,expired}, failed, queued)` | Provider outcome can precede completion or requeue. A later skip can leave an earlier hold. | Require done and terminal evidence, including exact expiry Email linkage when applicable. Otherwise defer. |
| Repair `(done, -, skipped, cancelled)`, `(done, expired, failed, cancelled)` | F14 denial before or after attempt | Terminal with verified denial |
| Dispatch `(pending, -, {-,skipped}, queued)`, `(pending, {dispatching,unknown}, queued, queued)`, `(pending, settled, sent, queued)`, `(pending, {released,expired}, failed, queued)` | Admission, dependency wait, backoff or missing finish | Deferred. B-039 has no attempt time. Verify predecessor and replay decision. |
| Dispatch `(sent, settled, sent, succeeded)`, `(sent, settled, sent, queued)` | Finish or replay succeeds, or F14 recognizes settlement | Terminal |
| Dispatch `(fallback, -, {-,skipped}, succeeded)`, `(fallback, {released,expired}, failed, succeeded)` | No channel, refusal, rejection or replayed expiry | Terminal with matching evidence |
| Dispatch `(superseded, -, {-,skipped}, cancelled)`, `(superseded, expired, failed, cancelled)`, `(uncertain, expired, failed, cancelled)` | Never announced, denied, stale with uncertainty or expired replay | Terminal only with matching evidence. Retain uncertain quota and dependency history. |
| OPR `({pending,claimed,completed,suppressed}, -, -, -)` | Reported and day-three stages have private holds | Defer pending/claimed or any hold, even on terminal owners. Keep OPR off including report-time kicks. |
| B-028 `({queued,claimed,captured,accepted,failed,unknown,skipped}, -, -, -)` | Generic LINE attempt, no B-033 envelope | Investigate queued/claimed attempts. Other attempt outcomes are terminal for this census. |

**Stop conditions.** A running notice, invalid zone, shared or mismatched lineage, orphan, unproven expiry, conflicting acceptance, unexpected channel or partial Email chain blocks automatic repair. Preserve evidence, reconcile the source and obtain a new preview. Do not infer closure from a deadline. Investigate any dispatch evidence after an operator drain or overlap between a handoff Email owner and a live or successful LINE attempt. These are incidents without an automatic exit. Preserve both channels, stop dispatch and request an audited correction. No allowance or carry applies.

## Baseline and verification

Verify the raw SHA-256 of `20261231235625_line_pending_drain.sql` against `9c89c0022f2d16b6100cd5600d04b41acb87842c03ae0b2b8b9a8a107801f1da`. The number follows the migrations that reached main first; no later one changes the two replaced functions.

Base `5b2d6ccf`, review base `a21a7e3d`. Expect hosted owner `postgres`, search path `pg_catalog, pg_temp`, service_role only and owner-only helpers. The two replacements are `b120_sent(uuid,uuid)` and `b033_push_reserve(uuid,uuid,uuid,uuid,integer)`. The latter retains its original `pg_catalog, public, app` search path, two-second lock timeout, owner and grants from 20261107000000. LINE uses a dedicated pending check because 20261231225000 b028_delivery_claim and b120_email_start need shared authorization after Email admission. That migration also owns completion, repair token checks and Email start/cancel. The OPR kick uses 20261231230000 owner_payment_reminder_reported_due.

E/F requires separate review for legacy drains, dispatch dependencies, repair leases, OPR drain and reconcile. Reverify the 20261231220000 finish and 20261231216000 reconcile body pins (`0f4b5bb4b17c0a864ef9131e17424771`, `a9f0ba2431f8377d8b5db38060ad9709`) before that work.

After commit, use fresh disposable databases for each side of the proof. Run `node scripts/red-on-base.mjs --base 5b2d6ccf --test src/server/b137-p0-runner.integration.test.ts --expect 'LINE_DRAIN_H1_QUEUED' --cmd "bash scripts/red-on-base-db.sh {tests}"`. Repeat with the same `LINE_DRAIN_` prefix and each of `H2_STRANDED`, `H2_RENT`, `H2_PAID`, `H3_OVERWRITE` and `H3_STALE_WORKER`. Use `src/server/b120-visit-handoff.integration.test.ts` for `LINE_DRAIN_H2_VISIT`. A setup failure, skip or missing prerequisite is inconclusive. Verify the catalog, full RLS suite and separate product-map update before release.

For the review changes, repeat the runner proof on `a21a7e3d` with `LINE_DRAIN_MISSED_REFUSAL`, `LINE_DRAIN_CORRECT_SUCCESS`, `LINE_DRAIN_MISSED_SUCCESS`, `LINE_DRAIN_CANCELLED` and `LINE_DRAIN_LATE_EMAIL`. Against `159a1bf9`, verify `LINE_DRAIN_CANCELLED_RESERVE` with the old recipient hook. One test holds lock 33 directly and checks the second backend receives `55P03` from the claim lock. The other pauses after BEGIN before reading settings and resumes after the competing commit and reopening. Bound both sessions with statement and lock timeouts. Check SQLSTATE directly for raw queries and in `cause.code` for service-wrapped failures. The rollout test checks a clean census independently of proof that the old invocation ended.
