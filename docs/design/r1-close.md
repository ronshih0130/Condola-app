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
