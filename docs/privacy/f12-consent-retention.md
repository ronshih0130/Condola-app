# F12 — consent evidence retention

The decision sources are legal audit `audit-1219-findings.md` F12, `decisions-1219.md` question 7 (Ron, 2026-12-19, CoS relay), and Ron's F12 implementation brief. Keep the evidence during the partnership and for five years afterward. After that period minimize the evidence row as specified in the brief.

## Scope and rule

- `public.partner_agreement_consents` records the company's partner privacy and partner agreement acceptances. Its `company_id` currently cascades on organization deletion. Its immutable acceptance includes document type, version, locale, full-text SHA-256, timestamp, subject ID, representative name, authority declaration, actor role, IP address and user agent.
- `public.consents` records general terms and privacy acceptances at account level. Privacy F already preserves these events on auth-user deletion by clearing `user_id`. There is no organization ID, and an account can have relationships with multiple organizations. F12 cannot safely attribute these acceptances to a particular partnership. They remain outside the eligible set.

### Partnership end

Use the recorded hard deletion of the organization as the conservative partnership-end boundary. `trg_organizations_audit` in `20261018120000_schema.sql` writes an `audit_log` event on actual organization deletion. The existing fields are `table_name`, `row_id`, `action`, `old_row`, `new_row` and `occurred_at`. The event survives the parent deletion because `audit_log` has no organization FK. The latest matching deletion event must be finite, at or after both consent and recording timestamps, and strictly earlier than five calendar years before the current statement timestamp in UTC. The original organization must be absent.

Organization deletion detaches the live `company_id` FK using `ON DELETE SET NULL` and preserves the original ID in `retained_company_id`. The acceptance itself and its identifying evidence survive detachment. Existing membership policies, partner consent readers and consent gates continue to use the live FK, so a detached acceptance cannot satisfy a live company's gate. This preservation applies even when minimization is disabled.

`organizations` has no partnership-end timestamp. `app.b030_subscriptions.provider_occurred_at` belongs to the mock provider lifecycle (B-030); cancellation there is insufficient evidence of actual partnership termination. Trial expiry, disabled live access, partner override expiry, consent age, and the absence of an organization without a matching deletion event are insufficient. Missing, ambiguous or non-finite deletion evidence leaves the record untouched.

### Minimum retained evidence

After five years, retain the row ID, original company ID (`retained_company_id`), document type/version/locale and full-text hash, consent timestamp and recorded timestamp. Preserve the authority declaration and actor role. Replace the raw `user_id` with `subject_hash`, a domain-separated SHA-256 of the original company and subject UUIDs, and clear `consenter_name`, `ip_address`, and `user_agent`. Name snapshots can contain email or other identifiers. This table has no separate email or phone columns. The company-scoped hash pseudonymizes the subject. The retained evidence remains subject to privacy controls.

## Acceptance criteria

- Given a company with partner privacy and agreement acceptances, when its organization is deleted, then the original evidence rows survive with the original company ID retained, and their live FK is detached.
- Given detached evidence with a confirmed deletion older than five calendar years, when the service runs a count-only request, then it returns the eligible count by table without modifying evidence, settings or audit records, regardless of the flag.
- Given the same evidence and an explicit non-count-only request, when the flag is missing, OFF, malformed or in dry-run mode, then the request fails closed without writes. When the flag is ON, exactly the eligible rows are minimized in place and a retry returns zero additional changes.
- Given current organizations, recent deletions, or missing deletion evidence, when the job runs, then their consent evidence remains untouched. General terms/privacy consents without a partnership attribution remain untouched.
- Given a client or an ordinary service SQL writer, when it attempts to mutate or delete acceptance evidence or forge a detached acceptance, then existing privilege and append-only restrictions deny it. Only the retention gateway may perform the defined minimization through the service-role grant. A normal acceptance still requires a live referenced company, subject, and valid attestation.

## Gateway and operation

The database gateway is `public.purge_due_consent_records(p_count_only boolean DEFAULT true)`. Only `service_role` is granted EXECUTE among API roles. Omitting the argument runs count-only. It returns a JSON object with numeric counts for `partner_agreement_consents` and `consents`. The second count is zero eligible rows under the current rules. Actual mode returns the number of newly minimized rows. There are no subject identifiers in the result.

`CONSENT_RETENTION_ENABLED` in `public.platform_settings` defaults to JSON string `"off"`. Only exact JSON string `"on"` allows actual mode. The gateway serializes actual runs, locks the enabled setting and serializes the eligibility check against organization changes. Actual mode requires a READ COMMITTED transaction so the check sees a fresh snapshot after acquiring locks. Count-only works in a read-only transaction and takes no write locks. Real mode should be invoked by the trusted operator during a low-traffic window after reviewing count-only output and obtaining the required activation approval. The setting remains OFF on deployment. The `ops/flags.yaml` entry assigns ownership to Ron and uses the existing quarterly expiry of 2027-03-31 PT. The gateway supports manual invocation.

Count-only invocation (service-role transaction):

```sql
SELECT public.purge_due_consent_records(true);
```

Actual invocation (service-role transaction, after flag activation):

```sql
SELECT public.purge_due_consent_records(false);
```

## Open questions

- What authoritative timestamp should represent a partnership ending without organization deletion? Confirm how a cancellation or termination is recorded and whether it can be reversed. Until decided, these organizations are ineligible.
- General `public.consents` has no organization attribution. Confirm the account-level retention rule (decisions-1219 lawyer question #8) and whether future events need a separate partnership relationship. Current memberships or contacts cannot establish historical attribution.
- Confirm with counsel (question #21) that the minimized evidence meets the necessary evidentiary standard, including the requested subject hash in place of the representative's name and retention of document hashes and authority declaration.
- Evidence already lost through the old organization cascade cannot be recovered by this migration. If deletion audit evidence is missing or removed under a future audit retention policy, confirm an authoritative replacement before minimizing such records.
