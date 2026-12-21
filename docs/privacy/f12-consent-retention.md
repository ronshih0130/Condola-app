# F12 — partner consent evidence retention

Decision source: `decisions-1219.md` §7A (Ron, 2026-12-19, CoS relay), legal audit `audit-1219-findings.md` F12 and the CoS clarifications of 2026-12-19. Retain partner consent evidence during the partnership. At the end reduce the evidence to the approved fields, then delete the record five calendar years after the end. Counsel question #21 (sufficiency of the evidence and retention period) is pending. Activation remains OFF.

## Scope and partnership end

`f12ret` is the sole F12 retention implementation. It depends on F24 from `la-consent` for representative-name capture. F24 records the name submitted on the consent screen without changing the profile. Signup uses the profile created in its transaction. The 12/19 ruling dropped the organization-name snapshot. Only the organization ID identifies the former company in retained consent evidence.

- `public.partner_agreement_consents` records the company's partner privacy and partner agreement acceptances. Preserve the full acceptance while the organization exists.
- `public.consents` records account-level terms and privacy acceptances. It has no partnership link. Privacy F preserves these events after account deletion. V1 retains them with no purge (counsel question #8 remains pending).

The CoS decision defines partnership end in v1 as recorded organization deletion. The `organizations` schema has no closure field. `trg_organizations_audit` in `20261018120000_schema.sql` records the deletion in the append-only `audit_log`, which survives organization deletion. Subscription cancellation (including the mock B-030 lifecycle), trial expiry, consent age and changes to access flags are insufficient evidence of partnership termination.

The organization must be absent and there must be exactly one deletion event for that ID, with the expected organization-delete shape, a finite timestamp at or after the consent and recording timestamps and at or before the evaluation time. Multiple deletion events, evidence of organization-ID reuse (multiple creation events or creation after deletion), missing or malformed evidence, or a still-existing organization make a record ineligible for either stage. The gateway never changes audit history.

Organization deletion detaches the live `company_id` FK using `ON DELETE SET NULL` and preserves the original ID in `retained_company_id`, even with retention OFF. Existing membership policies, readers and partner consent gates use the live FK. Detached acceptance evidence is outside company membership access and cannot satisfy a recreated company's consent gate.

## Two stages

1. **Reduce at partnership end.** For a detached, unreduced record with confirmed deletion evidence, retain only these evidence fields:
   - Organization ID (`retained_company_id`).
   - Document version (`version`) and full-text hash (`document_sha256`).
   - Consent time (`consented_at`).
   - Representative name (`consenter_name`) and authority declaration (`authority_attested`).

   Clear `user_id`, `doc_type`, `locale`, `recorded_at`, `actor_role`, `ip_address` and `user_agent`. The table has no separate email or phone columns. The prior writer could use email or the subject UUID in the name field. Clear recognizable legacy email/phone or UUID fallback values from that field too, without inventing a representative name. Legacy rows may have missing attestation or name evidence. The existing primary key `id` survives as the technical row identifier. A NULL `user_id` marks reduction. No subject hash is introduced.
2. **Delete after five years.** Delete the detached record when the evaluation time is strictly later than the organization deletion time plus five calendar years (UTC). At five years minus one day and at the exact anniversary the reduced evidence remains. At five years plus one day the record is eligible for deletion. If an unreduced record is already past the deadline, it is reduced and deleted in the same batch.

## Acceptance criteria

- Given an active organization, when either stage runs, then its evidence is unchanged, including if its subscription is canceled.
- Given a live company, when a consent is inserted, then the representative name must contain a non-whitespace character and be at most 200 characters long. A tab alone fails even on a direct SQL insert. Legacy evidence without a name can still detach.
- Given an organization deletion, when its evidence is detached, then only `company_id` and `retained_company_id` change. The former becomes NULL and the latter receives the original organization ID. The records remain hidden from company membership. Once the gateway runs with activation ON, exactly the approved evidence fields remain (plus the technical primary key).
- Given reduced evidence, when the five-year anniversary is reached, then it survives through that anniversary and is deleted once the anniversary has passed.
- Given missing, malformed or ambiguous deletion evidence, or an organization ID reused after deletion, when either stage runs, then the records are untouched.
- Given a count-only invocation with either flag state, when the gateway runs, then it returns numeric counts for each stage and writes nothing to consent, organization, setting or audit records. An overdue unreduced record counts in both stages.
- Given a non-count-only invocation with missing, OFF, malformed or dry-run flag state, then it fails closed. With ON, it processes at most 100 candidate records per transaction and retries make no duplicate changes. Account-level consents remain untouched.
- Given any client (including a tenant) or ordinary service SQL writer, when it attempts to change or delete evidence or forge a detached acceptance, then privileges and append-only guards deny it. Only the service-role retention gateway may perform the authorized two stages. Both gateway arguments, including the as-of override, are service-only. New live acceptances still require a live referenced company, subject and valid attestation.

## Gateway and operation

`public.purge_due_consent_records(p_count_only boolean DEFAULT true, p_as_of timestamptz DEFAULT now())` returns `{"reduced": N, "deleted": N, "consents": 0}`. Count-only returns the complete eligible counts and runs in a read-only transaction. Actual mode returns the changes in one batch. There are no record identifiers in the result. Only `service_role` has EXECUTE among API roles. The optional as-of time supports disposable-clone boundary tests and must never be supplied by product code. Normal operations use the default.

`CONSENT_RETENTION_ENABLED` in `public.platform_settings` defaults to the JSON string `"off"`. Only the exact JSON string `"on"` allows writes. The gateway serializes actual runs, locks the enabled setting and selects a batch. A partial index supports detached-candidate selection. It takes the organization SHARE lock only for the bounded write phase and rechecks eligibility after that lock to guard against recreation. Actual mode requires READ COMMITTED and a caller-set statement timeout of at most 30 seconds and idle-in-transaction timeout of at most 5 seconds. These settings must be set before the invocation so PostgreSQL arms the execution and idle timers. The lock acquisition timeout is five seconds. Commit each batch immediately and repeat until a fresh count-only call shows zero eligible records. Run during a low-traffic window only after reviewing the counts and obtaining separate activation approval. The flag remains OFF on deployment and expires per `ops/flags.yaml` on 2027-03-31 PT.

Count-only invocation (service-role transaction):

```sql
SELECT public.purge_due_consent_records(true);
```

Actual invocation (service-role transaction, after flag activation):

```sql
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL statement_timeout = '30s';
SET LOCAL idle_in_transaction_session_timeout = '5s';
SELECT public.purge_due_consent_records(false);
COMMIT;
```

## Deployment and legal follow-up

- Apply the in-place F12 schema/guard migration `20261231211000_f12_consent_retention.sql` and then `20261231211100_f12_consent_retention_validate.sql`. The replacement FK and retention-shape CHECK are installed `NOT VALID` and validated in the separate transaction. Legacy attestation checks remain `NOT VALID` to accommodate older records. Neither migration rewrites historical evidence or activates retention.
- Counsel #21 must confirm that the reduced fields and five-year period provide sufficient evidence. Counsel #8 must decide the account-level consent period. V1 has no account-level purge.
- Evidence already lost through the old organization cascade cannot be recovered. Only test users existed at the time (CoS 2026-12-19). If deletion audit evidence is removed in a future audit retention policy, an authoritative replacement must be established before either retention stage can run for those records.
