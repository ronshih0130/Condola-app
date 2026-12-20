# F21 — Audited receiving-account reads

Decision source — legal audit 2026-12-19, finding F21 and `decisions-1219.md`
("收款帳號完整讀取要走同一個留紀錄的入口"). This is a correction to the
existing B-003 / MGT-176 access guarantees (MGT-04, TEN-06, Round 46).

The 2026-12-13 storage fact in [the domain model](../phase0/domain-model.md)
records the original MGT-176 bypass. CoS ruled on 2026-12-19 that privacy J2
(`20261231181000`) owns the disclosure audit. F21 (`20261231214000`) builds
on J2 with a shared account reader, variable-length suffixes and the effective
live-organization settings permission.

## Acceptance criteria

- Given an authorized tenant of an active lease, when either the ordinary
  payment gateway or the MGT-176 tenant operation returns its full receiving
  account, then exactly one access record for that account must commit with the
  read. The ordinary gateway's attempt ID is preserved when it delegates.
  The same row carries J2's bank code and name snapshot and F21's safe
  suffix. A bank name containing the full digits, even with different
  separators, must be omitted from the snapshot and account display.
- Given an authorized administrator reading payment settings, when the gateway
  returns multiple full account numbers, then each returned account has exactly
  one access record with the settings attempt ID.
- Given a masked MGT-176 staff or owner view, when the view is read, then it
  exposes only masked account information and writes no payee access record.
  CoS 2026-12-19 requires all masked account projections to expose at most the
  last `min(5, floor(len/2))` digits, where `len` counts decimal digits in the
  account number. Five-, six-, ten- and fourteen-digit accounts expose exactly
  two, three, five and five digits respectively. The same rule applies to
  existing protected accounts, settings metadata, the flag-off tenant mask
  and suffixes in access and change audit records. Existing input validation
  remains in force. The flag-off path must read only cached metadata. A
  legacy cache with no verified length cannot justify displaying five digits.
  The firm and manager shell loaders have no suffix display and must not
  fetch the receiving account independently.
  Given a selection change whose previous account has only a legacy cached
  suffix and no protected number, the new history row stores a null old
  suffix. Its line and audit reason omit the suffix parenthetical whenever
  either suffix is absent. When both are known, the existing wording is
  exactly `修改了匯款帳戶（末碼 {舊} → {新}）`.
  Given an existing bank account, a direct update must not set its cached
  suffix to anything other than the safe suffix of its stored number. For a
  legacy-only row, the existing cache may be retained but cannot be changed
  by an update. The existing B-003 role-specific write restrictions apply.
  Existing B-003 attempt records for denied, missing, flag-off and write
  operations remain part of the B-003 audit contract.
- Given an active native administrator, when their effective live-organization
  permissions exclude `settings.edit` or their membership is paused, then the
  ordinary settings gateway denies the read and returns no account information.
- Given any authorized full read, when the access insert raises an error or
  is suppressed, then the statement cannot return the full number.
- Given a client or application DB role, when it attempts to bypass the
  gateways, then it has no direct privilege on the number table, the internal
  reader, or the historical unaudited reader.

## Database boundary

The gateways verify session, organization, environment, flag and role, and
lock the eligible bank account before full disclosure. The private
`app.f21_read_account_number` projects the authorized account or suffix
for that organization and account ID. It has no application-role execute
grant and performs no writes. The server adapters expose gateway results
after transaction commit.
The two service gateways and their private helpers pin `search_path` to
`pg_catalog, pg_temp` and qualify application relations and functions.

J2's `app.m176_gateway_internal` inserts one access row before returning a
full account. The direct service wrapper supplies a null attempt, so the
internal function generates an ID. On delegation `app.payee_gateway` passes
its attempt ID and skips its final insert after a successful disclosure.
Its settings loop retains one insert per account and its final insert
covers the legacy tenant read and other attempts. A suppressed insert at
any disclosure site aborts the read, including the whole settings batch.
The J2 bank snapshot trigger stays in place.

The MGT-176 account metadata helper now always returns masked data. Company
account saves compare the incoming number inside SQL as a boolean and compare
masked metadata, preserving the current-month change notice even if the number
changes while its masked suffix stays the same.

The obsolete `public.tenant_payee_account` has no app caller. Its signature
is retained as a denied entry for compatibility, and its execute privileges
remain revoked. No application role can directly select the protected table.
The audit record uses the existing attribution and `account_last5` fields.

The suffix rule counts decimal digits after removing other characters. With
fewer than two digits, the suffix is null. The cached and access-log suffix
columns accept one to five digits or null. The migration repairs cached
suffixes for existing protected accounts, and the number-sync and audit
triggers apply the rule to future writes. The number-sync trigger updates the
cache after the protected number is stored, so the bank-account guard can
validate the cache against the stored number even during gateway writes.
The cache records the verified display limit so flag-off reads need no
protected-number lookup. Legacy-only rows retain their stored metadata.
Without a verified limit the flag-off projection masks the supplied digits
conservatively. Selection history requires a verified source on both sides.
Generic bank-account audit payloads omit suffixes that cannot be verified
against the protected number. Cache repairs must also omit bank names
containing the protected digits from both row images. The dedicated number-change audit records the
correct old and new suffixes. Historical MGT-176 selection lines omit their
unverified suffixes when read by staff, owners or the audit screen.
New selection lines include the sanitized suffix pair with the label 末碼
only when both sides have verified suffixes.
Previously persisted append-only audit payloads remain intact.
The ordinary settings gateway checks active native admin membership,
`app.b056_member_paused` and `app.b017_effective` against the live organization.

## Verification

`src/server/j2-payee-audit.integration.test.ts` and
`src/server/f21-account-read.integration.test.ts` exercise the same gateways
as service-role transactions on disposable clones. They check row counts,
attribution, snapshots, masked views and privileges, and inject insert
failures to verify fail-closed behavior. F21 verifies exact suffix lengths
for 5-, 6-, 10- and 14-digit numbers across
both writers, cached metadata, staff/owner/flag-off tenant views, settings,
access and number-change audits. It also checks masked selection history,
formatted numbers and the zero-length suffix case. It attempts an unsafe
direct cache update on a protected short account and on a legacy-only row,
and verifies that moving away from a legacy-only six-digit account creates
safe history and audit text. The disposable clone's stale-cache fixture
temporarily disables only the bank guard to simulate pre-F21 corruption.
`src/server/b073-audit.test.tsx` checks both audit screen projections.

The red-on-base expect string is `F21_FULL_READ_LOG_COUNT|F21_MASKED_SUFFIX_DISCLOSURE|F21_SETTINGS_PERMISSION|F21_ACCOUNT_CACHE_GUARD|F21_LEGACY_SELECTION_SUFFIX`.
J2 already logs direct disclosures. A five-digit account distinguishes
the merged path from J2 alone by exposing just two digits on the same row.

The MGT-176 eligibility predicate reads `clock_timestamp()` with a hard cutoff
at 2027-02-01 08:00 UTC. PostgreSQL's transaction timestamp cannot pin that
wall clock. The integration fixture retains the production expiry of
2027-02-01 07:59:59 UTC and requires a database clock before it.
