# Gate b · LINE pending drain r5 · A–D and X

For one independently approved Brand 3 test org, retire idle B-136 claims and B-120 LINE handoffs and settle stranded attempts. PLT-55, TEN-56, G4 and F14 still govern delivery. No UI, recipient lookup, send, fallback, Email enqueue, quota release, flag change, history deletion or org-wide expiry. Preserve independent Email, bells and preferences. A clean readout grants no sending authority.

## Blocker → exit

| Stored evidence | Exit with producers stopped and sends closed |
|---|---|
| Existing B-136 claim or pending B-120 LINE handoff | Drain only an idle owner. Suppress with `operator_drain`, cancel its exclusive queued notice if present. An unattempted handoff may have no notice. |
| H1 · queued LINE after rejection or expiry, owner already terminal | Settle only a matching failed attempt with a terminal reservation. Preserve the terminal owner, verify any Email fallback through its attempt, fail the queued delivery. Report queued fallback Email separately. |
| H2 · no longer selectable after midnight, payment, epoch change or visit response, or no fallback address | After the earlier B-033 deadline, settle one claim without checking current send eligibility. Expire dispatching/unknown with `has_unknown`, clear the token, retain both counters, suppress the open owner and fail the queued delivery. Released/expired failures can close the same way. Keep an existing independent rent decision. |
| Settled reservation, missed owner mark | Require matching successful LINE evidence. Mark the open owner sent. Never downgrade success or change quota. |
| H3 · open, missing, malformed or recently changed gate, recent attempt, busy worker, changed preview | Refuse. Verify shutdown again, wait, preview again. Both handoff send hooks require the exact pending claim under dispatcher lock 33. Only a pending owner can be marked sent. Shared Email authorization must still accept status `email`. |
| Unclaimed, unsuppressed LINE admission | Wait through the occurrence's local day. No marker or rent gateway changes. |
| Unclaimed legacy source or discoverable repair | Count and show as unreachable only with same-snapshot effective v3 and legacy denial. Otherwise wait for age-out or fail. The repair scan restarts after a 15-minute gap and caps history at 24 hours. |
| Any stored legacy rent, repair, dispatch, OPR stage or hold, or B-028 open LINE attempt | Stop. No carry or discount. B-039 has no attempt time and no apply here. Investigate B-028. Require deferred lanes empty and owner_payment_reminders off throughout, including tenant reports. |
| Reserved, conflicting or incomplete evidence, running notice, orphan, invalid zone or unknown pairing | Stop and investigate. A stale deadline alone never proves terminal history. |

## Operator contract

1. Pause producers, scheduled and manual workers and the report-time kick. Verify all invocations finished. Pin the approved target, test org, run and quiet start outside the database. Bind `app.active_org_id` transaction-locally for each call. Never use a user-supplied scope.
2. In one REPEATABLE READ READ ONLY transaction cover the entire org roster with `app.line_pending_readout(org, quiet)`. Require all seven lanes, raw counts, brand proof, source hazards and zero unattributed evidence. Totals include future, deferred and unbound work. Linked evidence counts once. No allowlist discounts in this slice. Recheck after every change and in a new snapshot after the last commit.
3. Preview `app.line_drain_v3_rent`, `app.line_drain_handoff` or `app.line_settle_uncertain` with (org, run, quiet, refs default NULL, dry_run default true, approved_digest default NULL). First page orders actionable work first then stable reference, at most 100 with full total. Repeat after each batch. Explicit lists contain 1–100 distinct references. Apply one approved reference and digest in a short READ COMMITTED transaction with a bounded statement timeout. Errors roll back the whole item.
4. Apply locks the global line_push row and requires JSON false since at least the verified boundary, 5 minutes to 24 hours ago. Five minutes covers the notification SLA and exceeds the 10-second transport bound. Timestamps cannot prove shutdown. Keep Brand 3 on. Lock rent parents before claim as in b037_prepare, take advisory 33 before handoff and reservation, lock companions without waiting, reclassify and compare the approval. Require finite attempts strictly before quiet, or no attempt. Never settle a live dispatch.
5. Hash references as `sha256/` plus hex SHA-256 of UTF-8 org/table/row using schema-qualified tables. Bind approval separately to operation, org, run, quiet and state. Each change appends one minimal service audit with run, lane, hashed reference, statuses and changed columns. Replays, refusals and previews write nothing. Retain protected receipts outside the repo.

## Baseline and verification

Base `5b2d6ccf`, migration `20261231235000_line_pending_drain.sql`. Expect hosted owner `postgres`, search path `pg_catalog, pg_temp`, service_role only and owner-only helpers. Only `b120_sent(uuid,uuid)` from 20261124160000 is replaced, with a literal md5 preflight and the added predicate `AND d.status='pending'`. Both worker paths must run the new code before use. LINE uses a dedicated pending check because 20261231225000 b028_delivery_claim and b120_email_start need shared authorization after Email admission. That migration also owns completion, repair token checks and Email start/cancel. The OPR kick uses 20261231230000 owner_payment_reminder_reported_due.

E/F requires separate review for legacy drains, dispatch dependencies, repair leases, OPR drain and reconcile. Reverify the 20261231220000 finish and 20261231216000 reconcile body pins (`0f4b5bb4b17c0a864ef9131e17424771`, `a9f0ba2431f8377d8b5db38060ad9709`) before that work.

After commit, use fresh disposable databases for each side of the proof. Run `node scripts/red-on-base.mjs --base 5b2d6ccf --test src/server/b137-p0-runner.integration.test.ts --expect 'LINE_DRAIN_H1_QUEUED' --cmd "bash scripts/red-on-base-db.sh {tests}"`. Repeat with the same `LINE_DRAIN_` prefix and each of `H2_STRANDED`, `H2_RENT`, `H2_PAID`, `H3_OVERWRITE` and `H3_STALE_WORKER`. Use `src/server/b120-visit-handoff.integration.test.ts` for `LINE_DRAIN_H2_VISIT`. A setup failure, skip or missing prerequisite is inconclusive. Verify the catalog, full RLS suite and separate product-map update before release.
