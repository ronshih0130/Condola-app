# Applicant retention (F01)

Ron approved decision 5A on 2026-12-19 (CoS relay, `decisions-1219.md` §5).
The implementation follows `audit-1219-findings.md` F01 and §4, `data-flow-inventory.md` §1.2 and §9, B-005 / TEN-29, and B-045 / PLT-30.

## Data and clocks

| Source | Data in this implementation | Expiry |
| --- | --- | --- |
| Website plan application (`/pricing/apply`, B-045) | `public.pricing_apply_requests`: company, phone, plan, unit count, notes, optional user and org references, payment stamps | One calendar year from the latest of `created_at`, `paid_received_set_at` and `last_activity_at`. The new nullable `last_activity_at` records subsequent changes to the request, including status/notes and correction of a payment stamp. Existing rows with no recorded later activity use creation. |
| Unit QR rental application (B-005) | `app.b005_unit_qr_applicants`: submitted name, phone, email, unit, org, account and contact; related `app.b005_unit_qr_contexts`: token/handle hashes, scan IP hash, user, scan and completion times; forms and selection references | 90 days from the latest of applicant `created_at` and creation, scan or completion of contexts bound to the same org, unit and user. A bound context with no applicant row expires 90 days after its own last recorded activity. |

The source is established by the applicant's table. F01 identifies website *service-plan* applications and unit QR *rental* applications. These are the two application tables in this revision. The calculation uses UTC and includes the instant the window elapses.

## Acceptance criteria

- Given an unsuccessful plan request or pending QR applicant with no protected relationship, when its source window has elapsed, then it is eligible for disposal; a recent submission or recorded activity defers disposal. Activated plan requests, requests with payment received and requests linked to paid activation are retained.
- Given any current lease party, including a draft, ended, cancelled or voided lease, or a historical party recorded in the lease-party audit trail, then the connected applicant is ineligible. Any org membership (including inactive membership), owner or vendor contact, vendor account or lease-linked unit binding also makes the associated user ineligible across organizations. Identity is resolved through current and recorded historical account/contact relationships and the private QR mapping. Anonymous website plan submissions have no linked account.
- Given an eligible QR applicant, then its submitted personal data is deleted with its application, and its expired bound contexts are deleted with their forms and selection references. An expired, account-bound unfinished context without an application is also eligible if the account is unprotected.
- Given a QR-created contact (`app.b005_unit_qr_contacts` provenance), then it is deleted only when all of its applications are being deleted and it has no independent contact data or dependent records. A contact referenced by another application's fresh row is retained until that application is due. Existing directory contacts reused by B-005 are independently sourced and survive. When a QR-created contact has additional business records or independently entered personal fields, defer its applications for review to avoid cascading into unrelated business data. The B-005 contact provenance tombstone survives to preserve the existing masked contact-audit behavior.
- Given the default OFF flag or an invalid/missing flag, then a destructive call fails closed. A count-only call returns only counts of exactly the eligible QR applications, plan applications, QR contexts and QR-created contacts. It performs no mutation, including audit writes. With the flag in `dry_run`, even an explicitly destructive call only counts. With the flag `on` and an explicit destructive argument, disposal is atomic. Retry after success finds no already-deleted records.
- Given an anon or authenticated caller, then the purge gateway cannot be executed. Service-role execution is the sole application-facing grant.

Neither applicant table nor the applicant QR context, form or selection table has a storage-object reference. Contacts can acquire independent identity documents and other business data after signup. The purge detects those dependencies before removing a QR-created contact, so it cannot cascade-delete an identity document reference and leave its object behind. Those records remain under their separate retention procedures.

## Invocation and activation

`public.purge_due_applicants(p_count_only boolean DEFAULT true)` returns one row of aggregate counts (`qr_count`, `plan_count`, `qr_context_count`, `qr_contact_count`). Invoke the gateway as a maintenance operation through the existing service-role transaction path (`svc(null, ...)`).

`public.platform_settings.APPLICANT_PURGE_ENABLED` uses the ID purge JSON string convention (`"off"` by default, `"dry_run"`, `"on"`). The registry review date of 2027-03-31 follows the other March 2027 flag reviews. Activation requires a separate approved operation.

1. With the flag still OFF, call `SELECT * FROM public.purge_due_applicants()` in a read-only service transaction. Review the four counts.
2. After approval of actual disposal, set the flag to `"on"` and call `SELECT * FROM public.purge_due_applicants(false)` in a short READ COMMITTED service transaction. Return only the counts; the contact deletion uses the existing masked audit trigger.
3. Return the setting to `"off"` after the operation and repeat the preview to verify remaining eligible counts. A busy concurrent signup, contact/link edit, or lease/member change can cause a lock error; retry in a new transaction. The deletion obtains non-waiting locks, rechecks the flag and reads eligibility after the locks. No partial disposal is committed if any step fails.

## Open questions

- B-005 completion can bind an existing authentication account and also copies the submitted name into `profiles.display_name`. The application schema lacks exclusive provenance of the auth account or shared profile data. Confirm the separate account/profile erasure rule for QR-only users, including uncompleted signup accounts. This purge covers application-owned data and QR-created directory contacts. General account erasure requires the separate decision.
- For historical website plan applications, no last-correspondence timestamp exists beyond the stored creation/payment timestamps. External correspondence that never changes the request cannot be measured. Decide how staff should record such correspondence and reconcile legacy rows during the preview review.
- Confirm treatment of QR-created contacts with independent business data/storage references or added personal fields, and the retention period for unbound/anonymous scan contexts. The purge defers those cases. Retention of historic audit records, consent evidence and backups is separately governed (inventory §7 and `decisions-1219.md` lawyer questions #8, #17, #19); resolve those policies before claiming complete erasure across all systems.
