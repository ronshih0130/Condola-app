# Privacy D — lease expiry (CoS review ruling)

B-124 Ron Q6 and J32 CoS Q1 (2026-12-06): a holdover with no actual departure keeps overdue reminders and full-month billing.

## Edge cases

- Contractual end is inclusive in the organization timezone. An active lease is eligible only after its end date, with explicitly known contractual origin (`id_retention_auto_end = false`) and positive departure evidence: a recorded actual move-out before today, or declined renewal without a recorded move-out.
- Explicit month-to-month and NULL renewal status block automatic expiry. Undecided renewal without actual move-out remains active. A future or today's recorded move-out blocks expiry even if renewal was declined.
- Unknown contractual origin remains unknown and active. The migration backfill uses the same maintenance function and does not infer provenance. Aggregate notices count skipped past-end candidates without individual details.
- Planned notices alone do not constitute actual departure. No new billing logic is introduced.

## Known limits

- A final period still unbilled when a lease auto-ends goes through the J32 full-bill flow. The legacy monthly-rent operation rejects non-active leases (`src/server/monthly-rent-operation-plan.ts:23`).
- The monthly utility run loads only active occupants (`src/server/utility-posting.ts:154,1341`), so an ended tenant's final-period utility days need the MGT-170 post-lease flow.
