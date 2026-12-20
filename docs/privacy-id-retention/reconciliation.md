# F06/F07 — ID-photo retention edge cases

Under the retention clock for privacy v2.1 §4.3 and draft v3 §4.3, draft, cancelled, voided and declined leases are unformed. Other leases require `signed_at` or `fully_signed` evidence. For active, ended or terminated leases, an import or a recorded paper contract also qualifies. Each accepted replacement resets the upload clock for unformed leases. Failed or staged uploads do not reset it. Fixed-term and actual departure rules remain as in B-002.

An ongoing indefinite lease calculates no running clock (SQL infinity). Unknown lease origin is an exception, with access and purge withheld. Per the 12/19 CoS ruling, legacy rows may retain unresolved deadlines. Nonlegacy rows reject both the unresolved sentinel and SQL infinity (including a lease update that would introduce either). The historical deadline floor protects existing photos only. A replacement atomically clears the legacy marker with a new accepted upload timestamp. The marker cannot be restored.

Legacy accepted-upload timestamps are deliberately left NULL. The historical consent acceptance timestamp, where present, is the existing upload evidence; otherwise the original creation timestamp is the compatibility fallback. Legacy unknown origin remains blocked even where signature evidence is missing.

For a nonlegacy unlinked document, a recent accepted upload controls the 90-day deadline even when the creation date is old. If the document is subsequently linked to a formed fixed-term lease with known origin, the B-002 lease deadline applies. Terminating or cancelling an unformed lease preserves a preset end date or fills a missing date for lease bookkeeping. Its nonlegacy document still follows the accepted-upload clock.

## F25-AC5 integration with B-002 and F09

- Given an unlinked document, when only its creation date is old, a recent accepted revision remains outside the purge batch. Once the accepted revision is due in Taipei, the purge marks the document deleted and the existing F09 trigger routes its historical events through the owner-only writer. Consent revisions survive.
- Given an active fixed-term lease, active status alone is insufficient to start the end-date clock. Signed leases retain the B-002 lease lock and the day-90 access, preview and purge boundary.
- Given a signed ongoing lease without an end date, a new open-ended upload fails with SQLSTATE `23514`. A pre-existing legacy document can remain open until an authorized move-out notice sets the deadline. A different organization cannot change either record.
- On upgrade, replacing the two existing deadline triggers preserves their existing service-role execution privileges. The revision-aware `id_photo_gate` pins `pg_catalog, pg_temp`. Replaying the earlier photo migration alone uses its original `pg_catalog, public` path.

## Later reconciliation (requires GO)

1. Run the count-only audit under authorized read-only access; record aggregate reasons and counts.
2. Obtain a scoped GO for a private exception inventory. Assign the privacy operations owner and an explicit review deadline to each exception. Review contemporaneous signed contract, cancellation/void evidence, original agreed term, actual departure and upload/submit history; verify organization linkage.
3. Propose exact evidence-backed corrections to upload timestamp and lease provenance/end facts. Keep unresolved exceptions blocked; escalate missing evidence to the privacy owner for a deletion decision. Never infer dates from a manufactured close date.
4. Obtain separate GO for the pinned correction list and migration or repair transaction. Lock leases before documents, recheck evidence/current revision, and update only approved rows. Recompute deadlines and compare aggregate reason counts; record protected audit receipts.
5. Dry-run deletion eligibility and verify storage targets, including original and watermark. Obtain separate deletion GO; confirm deletion and backup expiry under the approved policy. Keep remaining exceptions assigned and tracked to closure.
