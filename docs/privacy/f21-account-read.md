# F21 — Audited receiving-account reads

Decision source — legal audit 2026-12-19, finding F21 and `decisions-1219.md`
("收款帳號完整讀取要走同一個留紀錄的入口"). This is a correction to the
existing B-003 / MGT-176 access guarantees (MGT-04, TEN-06, Round 46).

The 2026-12-13 storage fact in [the domain model](../phase0/domain-model.md)
records the original MGT-176 bypass. The F21 migration changes that read
path with the existing restricted-table storage model.

## Acceptance criteria

- Given an authorized tenant of an active lease, when either the ordinary
  payment gateway or the MGT-176 tenant operation returns its full receiving
  account, then exactly one access record for that account must commit with the
  read. The ordinary gateway's attempt ID is preserved when it delegates.
- Given an authorized administrator reading payment settings, when the gateway
  returns multiple full account numbers, then each returned account has exactly
  one access record with the settings attempt ID.
- Given a masked MGT-176 staff or owner view, when the view is read, then it
  exposes only masked account information and writes no payee access record.
  Existing B-003 attempt records for denied, missing, flag-off and write
  operations remain part of the B-003 audit contract.
- Given any authorized full read, when the access insert raises an error or
  is suppressed, then the statement cannot return the full number.
- Given a client or application DB role, when it attempts to bypass the
  gateways, then it has no direct privilege on the number table, the internal
  reader, or the historical unaudited reader.

## Database boundary

`app.f21_read_account_number` is the private number reader. The gateways first
verify the session, organization, environment, applicable flag and role, and
lock the eligible bank account. The helper reads the number scoped to both
organization and bank account, inserts the corresponding allowed record in
`app.payee_access_log` and returns the number only after a row was inserted.
It has no application-role execute grant. The insert and read run in the same
transaction, with no exception handler that can return a number on failure.
The server adapters expose their gateway results after transaction commit.
The two service gateways and their private helpers pin `search_path` to
`pg_catalog, pg_temp` and qualify application relations and functions.

The ordinary gateway uses this helper for the legacy tenant path and each
settings account. The MGT-176 gateway uses it for its authorized tenant path.
The original MGT-176 signature remains service-callable for staff and owner
operations used by the app. Its internal implementation accepts the attempt ID
from the ordinary gateway, so the private reader alone logs a successful
delegated disclosure. A direct MGT-176 call creates its own attempt ID.

The MGT-176 account metadata helper now always returns masked data. Company
account saves compare the incoming number inside SQL as a boolean and compare
masked metadata, preserving the current-month change notice even if the number
changes while its last five digits stay the same.

The obsolete `public.tenant_payee_account` has no app caller. Its signature
is retained as a denied entry for compatibility, and its execute privileges
remain revoked. No application role can directly select the protected table.
The audit record uses the existing attribution and `account_last5` fields.

## Verification

`src/server/f21-account-read.integration.test.ts` exercises the real gateways
as service-role transactions on a disposable clone, checks row counts and
attribution, tests the legacy and delegated paths, checks masked views and
privileges, and injects an insert failure to verify fail-closed behavior.

The red-on-base expect string is `F21_FULL_READ_LOG_COUNT`. The first disclosure is
the existing independently callable MGT-176 tenant operation, whose successful
result on base has zero corresponding access records.

## Open questions

None for the decided F21 access-logging correction.
