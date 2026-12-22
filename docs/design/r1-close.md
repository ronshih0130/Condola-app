# MGT-26 · Month close

A clear preview can go stale before submission. The selected calendar month
travels with the close form. Its counts and eligibility never come from the
browser. The page uses one read snapshot. The write repeats the same checks
inside the existing close transaction before its only insert. A failed brand
lookup leaves the page on v2. A write must establish the brand before proceeding.

* Count outstanding posted bank rows on active accounts, using the bank
  month population without pagination.
* Deduplicate overlapping ownership and management terms by owner and
  currency. Require a current issued document, an unchanged opening and a
  successful latest delivery for that version. Missing access or history
  cannot certify a close.
* Count outstanding expense decisions by incurred date, including returns.
* Compare invoices by billing period with confirmed allocations and stored
  unpaid balances, separately for each currency. An unpaid balance is fine
  when explained. Offsetting discrepancies must not hide a bad invoice.
  Only drafts require review outside the collectible set. Exclude terminal
  B-124 write-offs and voids from both totals and blockers.

## J7.7 R1-CLOSE · round 2

* The bank line requires `bank_matching`. The statement line requires both
  `owner_net_ledger` and `monthly_report_delivery`. If a required feature is
  off globally, outside the allow-list or off for this organization, mark the
  line complete and show 未啟用 / Not enabled. A failed lookup or unreadable
  enabled source blocks that line with `errors.monthCloseRetry`. Keep the
  authority checks even when a feature is off. Totals remain independent.
* Reject a future month in the organization's calendar using the existing
  invalid-month path (`errors.required`). An exact duplicate returns
  `errors.paymentState`. A later close also covers earlier months.
* Keep the selected month on lock contention (55P03), timeout (57014) and
  stale preview. Show the retry banner for contention or timeout and
  `errors.monthClosePending` for open items found on submission.
* Keep the month picker, utility card, open-month note and 尚未解釋的差額
  totals line. Remove 查來源 and the expandable invoice list.
* **PENDING Design wording** — 這個月已結束 / This month is closed and
  結束於 {time} / Closed at {time}. Replace the checklist and submit control
  with this state. Use the first close covering the month, in organization time.

The period advisory lock coordinates transfers. Other writers need not take
it. Lock the organization's source rows and foreign-key parents in successive
READ COMMITTED statements before recomputing. A new child needs a conflicting
key-share lock. Existing rows can move between periods, so date filtering belongs
in the calculation, not the locks. History is append-only and references the
locked statements. Contention or a failed read aborts the close. Keep the
calculation, history gateways and insert under the authenticated role.

Regression cases include a direct submission per failing category, new data
after preview, concurrent inserts and closes, stale delivery, disabled features,
failed reads, role and organization boundaries, and the legacy path.

## MGT-182a · AC6, AC8, AC9 (supersedes the statement gate above)

* For v3, check the selected month's statement roster (including issued
  reports without a mandate). From the first issued company period, find
  the earliest missing month per owner and currency with confirmed money,
  owner expenses or transfers. Ownership must overlap the month, including
  mid-month changes. No interpolation over empty months. A closed earlier
  month can still get its report. Recheck the opening after backfill.
* Compare with the latest version, including implicit v1. A reversal removes
  an input even if another payment replaces the same amount. Compare assessed
  expenses even when no rent was available to offset them. A generation replay
  is not a correction. A new version replaces the comparison baseline.
* One scoped, bounded read per snapshot. On read failure retry, never infer
  a disabled flag. Delivery remains conditional on both ledger and delivery.
  The gap and changed-input checks are independent of delivery. Ordinary
  current-month generation with delivery disabled awaits the rest of AC1.
* Block only with a working preview or detail action. Warn when generation
  would replay a draft/partial period, the preview excludes the owner, the
  calculator would reject the currency, predecessor or positive refund,
  correction is unavailable, or no staff member has both view and write
  permission. A viewer alone cannot bypass a repair another writer can
  perform. Generation works independently of the ledger. Preserve the
  existing close locks, authority checks and per-version delivery requirement.
  No change to issuance, amounts, payment acceptance or outbound behavior.
* The fixed private SELECT follows the statement-opening role boundary,
  rechecks active session, environment and effective staff authority and
  restores authenticated before returning. Only findings leave the reader.
  New private details save payment and expense values by source ID. Legacy
  details omit some inputs, so compare known source IDs and use confirmation,
  reversal and expense timestamps against the current version as a fallback.
  Transaction time can miss concurrent commits or flag unrelated edits.

### MGT-182a review · AC6–9 edge cases (supersedes the gate above)

* Inspect all issued calendar months through the selection, even after
  close, and use ownership history for omissions from the first issued
  company month. An owner who left remains visible. An archived contact
  cannot use a missing preview but can still have an issued report corrected.
  Show all unrepairable months and select the earliest repairable gap and
  opening per owner and currency after checking recovery. Never hide an
  independently changed report. A correction changes only its immediate
  successor's opening, only if its closing amount changed.
* The blocking switch is `statement_money_check`. Require JSON true for the
  organization, global enabled true and a valid allowlist containing the
  organization. Missing, malformed or failed switch reads mean warning only.
  Keep warnings in both views. Preserve MGT-26's independent current delivery
  and mandated opening requirements when ledger and delivery are enabled. Keep the
  retry gate for unreadable accounting data on close. Isolate the list check
  behind a savepoint and timeout, keeping the roster and offering retry.
  Show instructions and action links only to authorized writers.
* **Two currencies** (AC7 exception for this slice). Warn only, without
  generation, conversion or merging. For eligibility use half-open ownership
  overlap. The existing calculator includes future holdings and terms ending
  exactly on day one. Warn separately for money on those properties, even
  without a roster row. Payouts follow the recipient and currency directly,
  as in the calculator. Leave the calculation and preview fingerprint alone.
* Compare immutable private source projections by month. Include payment
  identity, collector, deposit, allocation amount, prior non-deposit amount
  and charge types/amounts (including the electricity-credit classifier),
  the active fee terms, raw advances in offset order with utility eligibility
  and run, and signed transfers and reversals. Ignore ordinary descriptions,
  attachments, ticket references, names, row versions and posting metadata.
  Compare the opening amount to the immediately preceding issued closing,
  independent of version identity.
* Older details retain transfer rows, fee terms, receipts, deposit identities
  and, when present, assessed offsets. Project old expense arrays onto money
  fields. Where evidence is missing use the version creation or issue time
  against confirmation/reversal, allocation, expense and transfer timestamps.
  A generic expense edit time cannot distinguish metadata from a financial
  edit. Use entry, approval and void times. For a fee with no saved terms,
  use the rule edit and agreement creation times. If issue time is missing,
  fall back to the statement creation time.
  Historical attribution, utility classification, removed sources and prior
  values can be unknowable. Concurrent transactions may share or predate the
  cutoff. No historical rewrite.

### MGT-182a · explicit reporting start (AC6–9, supersedes review above)

| Store | Who can set it | Audit | Isolation | Missing or invalid | Migration |
| --- | --- | --- | --- | --- | --- |
| **organizations.settings.reporting_start_month** | Org admin under existing update policy or authorized operator | Organization audit trigger | Session org row, RLS | Warnings only | No |
| Separate feature_flags key | Same writers | Same trigger | Same row | Warnings only, but a month conflicts with boolean override conventions | No |
| Dedicated period field | Would need a settings writer | Would need change history | Org-scoped RLS | Warnings only | Yes. month_closes records completed closes, not reporting intent |

Use the existing settings object. At partner admission record the agreed
Gregorian month (JSON string `"2025-03"`, exact YYYY-MM, years 0001–9999)
and enable `statement_money_check` for that organization. Keep the default OFF.
There is no new settings UI or automatic activation. Compare calendar months
in the organization time zone. Never derive the start from trial activity,
the first statement or close, or the date the flag was enabled.

* Given a missing or malformed start, or a selected month before it, all
  statement issues are warnings. Keep optional actions without instructions
  to fix. Unrelated close checks and read failures retain their own rules.
* Given a valid start, check money from that month inclusive, even before
  the first issue. Show earlier money gaps even with no issued reports.
  An earlier gap or opening cannot hide the first repairable issue in the
  reporting period. Only the
  strict money switch can block on gaps, changes or openings, including
  mandated openings. Current preparation and delivery keep their separate
  MGT-26 switches within the reporting period.
* For preview, issue, correction and comparison, a predecessor must be on
  the same side of the start. The first in-scope statement opens at zero
  under the existing no-predecessor rule, even with an unreadable trial
  correction. Later statements carry the latest in-scope issued closing.
  A valid start defines this accounting boundary independently of the
  blocking switch. Without one, retain legacy carry-forward. Never rewrite
  history or discard earlier allocations needed to classify current receipts.
