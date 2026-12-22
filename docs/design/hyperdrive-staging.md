# Hyperdrive staging trial

This is a connection-routing experiment on the staging Worker. No product state, schema,
permission or production configuration changes. The staging operator owns the switch
and should turn it off at the end of the comparison. Remove the trial configuration
after evaluation unless a separate rollout is approved.

## Connection and transaction boundaries

- Keep the direct staging `DATABASE_URL` in place. Configure Hyperdrive for the same
  staging database and login role. **Disable query caching on the Hyperdrive config**
  before binding it. Permission checks, session revocations and org-scoped reads must
  never see cached rows. The switch controls routing only.
- `env.staging` binds the staging config `574ba4a2c2ec4c8fa6a25e00535a79b0` (caching off). The binding
  must resolve at deploy time, even for the off baseline; a wrong ID fails `wrangler deploy`. Production has
  no Hyperdrive binding. The installed `pg` 8.23.1 meets the
  8.16.3 minimum. Keep one client per operation, including deferred work.
- Only the literal string `"true"` selects a nonblank request binding connection string.
  Missing or unreadable context, binding or string falls back to the existing direct
  path. Never replay a failed query or transaction on another connection.
- F03 missing watermark edge case. Two requests may both miss the initial read.
  Serialize the recheck, decrypt, burn and all ciphertext chunks on the same
  `hashtext(documentId + ':' + slot + ':wm')::bigint` transaction lock. A waiter
  reads the committed copy. Roll back failed creation, never expose the original,
  and keep the awaited download audit before delivery. Backfill already has an
  outer service transaction and must never start or commit a nested transaction.

## Transaction pooling sweep

Static review of non-test `src` files. Paths below are relative to `src/server`.
Checked SQL strings including multiline statements, role restoration and named
`pg` query objects. Excluded test files, `UPDATE … SET` assignments, UI text
and JavaScript methods. Historical fixture matches are included for clarity.
This does not certify SQL outside `src` or the deployed database.

| Hit | Verdict | Scope and action |
| --- | --- | --- |
| `id-docs.ts` original lines 1022, 1053, session lock and unlock | Converted | `pg_advisory_xact_lock(hashtext($1)::bigint)` in the caller's transaction. Backfill takes locks in document/slot order and holds them until batch end. |
| `auth.ts` 1115, invite statement timeout | Converted | Moved the same eight-second timeout inside the existing transaction with `SET LOCAL`. |
| `seed.ts` 28, 46, replication role | Converted | Both replica and DEFAULT are local to the existing reset transaction. The explicit reset still precedes inserts. Never run reset as part of this trial. |
| `b017-custom-role-governance.ts` 190, `SET TRANSACTION READ ONLY` | Safe | Applies only to the current transaction. |
| `SET CONSTRAINTS ALL IMMEDIATE` in `domain.ts` 1965, 1979, `owner-transfers.ts` 66, 78, `record-archive.ts` 149, `repair-owner-override.ts` 29, `repair-owner-policy.ts` 30, `staff-profile.ts` 66, `tenant-directory-edit.ts` 42 | Safe | PostgreSQL resets constraint timing at transaction end. |
| `RESET ROLE` in `auth.ts` 1281, 1294, `b017-custom-role-governance.ts` 130, 143, `b109b-run-split.ts` 35, `domain.ts` 657, 1551, `notification-event-producers.ts` 56, `partner-consent.ts` 291, `payment-center-events.ts` 31, 52, `portal-invite.ts` 226, 241, 251 | Safe | Returns to the connection default. Role overrides use `SET LOCAL ROLE`. No operation depends on a role carrying over to the next transaction. Use the same login role and verify role isolation on staging. |
| `vendor-document-bytes.ts` 17, temporary chunk table | Safe | Created and consumed in the caller's transaction with `ON COMMIT DROP`. |
| `fixtures/id-migration/20261022180000_tenant_id_check.*.sql` temporary tables (b888ccd 205, pr9e-variant 332) and `SET search_path` (b888ccd 62, 202, pr9e-variant 34, 152, 162, 179, 329, 406), `fixtures/j32-full-bill.ts` 24 | Safe | Historical/test-only SQL. Both tables drop on commit. Search paths are function attributes. |
| Other advisory locks, `SET LOCAL` and `set_config` including JWT, org, environment, session projection and SVG staging | Safe | All advisory calls use transaction variants. All SQL `set_config` calls have local=true, including multiline calls. No `set_config(..., false)`. |
| `LISTEN`, `UNLISTEN`, `NOTIFY`, `pg_notify`, SQL `PREPARE`, named prepared queries, cursors `WITH HOLD`, persistent temp tables | Safe | No executable hits. |

## Benchmark procedure

1. Use a single staging build, database snapshot, client location and set of
   synthetic personas for both passes. Verify the binding targets staging with
   caching disabled. Keep production and the top-level Worker configuration
   unchanged. Verify permissions and real connection activity using staging
   telemetry. A mode label alone cannot prove the binding was used.
2. Supply `BASE_URL` (trusted HTTPS staging origin), `DEMO_MANAGER_EMAIL`,
   `DEMO_TENANT_EMAIL` and `DEMO_PASSWORD` via the operator's protected environment.
   Use dedicated, consented synthetic accounts with password login, no pending
   MFA challenge, a tenant lease, and a brand_v3 manager with tenant list,
   payments and personal reminder access. Leave `DEMO_MODE` off. Do not reset
   data, change consent or share accounts with other testers during the run.
3. With staging `HYPERDRIVE_ENABLED="false"`, run
   `node scripts/hyperdrive-bench.mjs --mode off > off.json`.
   Change only that staging variable to `"true"` on the same build. Wait for it to
   take effect and confirm Hyperdrive activity. Run
   `node scripts/hyperdrive-bench.mjs --mode on > on.json`.
4. Compare per-route nearest-rank p50 and p95 in milliseconds. JSON goes to
   stdout and the table and LINE skip reason go to stderr. Each pass logs in
   through the email form at `/login` with separate session cookies, then makes
   50 sequential, full-body requests per route. Login is excluded. Redirects,
   missing page markers or unconfirmed saves invalidate the run.
   - Manager reads cover `/m/tenants`, `/m/payments` and `/m/notify`. Tenant reads use `/t`.
   - `POST /api/notify-settings` saves the observed personal `leaseExpiry` boolean
     unchanged. It updates metadata and can create audit rows. It sends nothing.
   - Skip `POST /api/line/webhook`. The deployed verifier uses a per-channel
     secret and the test fixture signature cannot authenticate on staging.

## Result, 2026-12-22

On staging since 2026-12-22, limit 15. Up to 20 requests at a time, 291 requests in all: at most 15 Hyperdrive
connections and 35 of the database's 60 in total, no 5xx or timeout, and no data from the other test company.
Median full page load from the US, 20 loads each, off then on:

| Page | Off | On |
|---|---|---|
| Today | 1,609 ms | 898 ms |
| Properties | 1,486 ms | 684 ms |
| Repairs | 1,166 ms | 488 ms |
| Tenant home | 938 ms | 433 ms |

These are warm loads. More than 20 at a time is untested. Before enabling another environment, compare the Hyperdrive
limit with that database's `max_connections` first: the default of 60 uses up a 60-connection database on its own.

## Kill switch and rollback

Set staging `HYPERDRIVE_ENABLED` back to `"false"` and apply the variable change.
New clients use `DATABASE_URL` directly once the change is active. Verify the
direct path and smoke-test the same pages, personal setting and watermark delivery.
This is also the response to connection failures after a binding was resolved.
If errors persist, restore the preceding staging Worker version and configuration.
No migration or production action is required.

Before rollout, run the full unit and disposable RLS suites. In particular,
`id-watermark-lock.integration.test.ts` observes one writer blocked at INSERT and
a second request waiting on its advisory lock, then checks identical bytes and
one row. It also interrupts a real insert and probes the key from a different
connection immediately after rollback, before the writer disconnects.
