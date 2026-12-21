# MGT-26 · Month close

A clear preview can go stale before submission. The selected calendar month
travels with the close form. Its counts and eligibility never come from the
browser. The page uses one read snapshot. The write repeats the same checks
inside the existing close transaction before its only insert.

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
  Drafts and write-offs need review but are not collectible. Show their
  references as blockers without inflating the billed or unpaid amounts.

The period advisory lock coordinates transfers. Other writers need not take
it. Lock the organization's source rows and foreign-key parents in successive
READ COMMITTED statements before recomputing. A new child needs a conflicting
key-share lock. Existing rows can move between periods, so date filtering belongs
in the calculation, not the locks. History is append-only and references the
locked statements. Contention or a failed read aborts the close. Keep the
calculation, history gateways and insert under the authenticated role.

Regression cases include a direct submission per failing category, new data
after preview, concurrent inserts, stale delivery, missing flags, duplicate
close, role and organization boundaries, and the legacy path.
