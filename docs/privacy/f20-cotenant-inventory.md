# F20 co-tenant privacy inventory

Scope: Ron's 2026-12-19 ruling and the app schema through
`20261231170100_privacy_f_validate.sql`. This inventory is based on migration
source and application call sites, with no live database access or user data.
Policy names below are the effective pre-F20 names. All references to staff
read access refer to the existing role and organization predicates, including
later environment and paused-member restrictions.

## Acceptance edge cases (2026-12-19 ruling)

- Given two different contacts on one lease, when either authenticates as a
  tenant, they can select their own party, payer and signer rows. They cannot
  select the other's contact reference, rent share, payment reference, last
  five digits, payer identification or signature evidence.
- An occupant who is a party has the same self-only boundary. Unrelated and
  anonymous callers cannot read the parties' records or lease balance.
- A payment explicitly attributed to a different contact cannot become visible
  merely because the caller submitted it, or owns another contact on that lease.
  For historical tenant-portal reports with no payer contact, the submitting
  user is the only identifiable subject and must still be a party to the lease.
  Unattributed staff-entered payments have no tenant subject.
- Payment allocations and invoices with a bill-to contact are subject to the
  same party boundary. Invoice rows without an identified party can still
  supply shared lease billing information; invoice lines follow their parent.
- Each party can see the same lease total due, including when the invoices are
  addressed to another party. The report limit continues to subtract the
  lease-wide submitted total, without disclosing the underlying reports.
- If invoice currencies conflict with the lease currency, the legacy lease
  reader still returns the admitted lease details, with invoice totals and
  lines omitted. The report guard still requires a valid lease-wide aggregate.
- Existing staff read predicates and owner/vendor visibility remain as before.
  Existing repair-ticket access stays in force.

## Effective reads before F20

The baseline is `20261018120000_schema.sql`. Checked later migrations for
policy creation, alteration and removal across all 289 pre-F20 SQL migrations,
grants/revokes, view definitions, and replacements of the referenced helpers.

| Object | Party-specific fields or evidence | Effective tenant read condition | Source / disposition |
| --- | --- | --- | --- |
| `public.leases` | lease-level signature state, execution time, document reference/digest; reserved template JSON and free-text notes | `tenant_lease_read: status <> 'draft' AND app.is_lease_tenant(id)`; team_read and owner_lease_read independent | Baseline 501–537, 2155. No structured co-tenant signature or contact columns; shared legal-document/lease metadata question below. |
| `public.lease_parties` | contact_id, role, rent_share_bp, row ID | `tenant_parties_read: app.is_lease_tenant(lease_id)`; team_read also permits members | Baseline 563–573, 2156; unchanged in later migrations. Tighten tenant policy. |
| `public.lease_signatures` | contact_id/member_id, signer role, status, signed_name, signature_file_id, document digest, consent, time, IP, user agent | `tenant_sig_read: app.is_lease_tenant(lease_id)`; team_read also permits members | Baseline 579–594, 2157; unchanged in later migrations. Tighten tenant policy. |
| `public.payments` | payer_contact_id, payer_account_last5, reference, proof_file_id, submitted_by, confirmation/rejection metadata; replacement links | `tenant_payments_read: app.is_lease_tenant(lease_id)`; team_read and `owner_payments_read` (confirmed and property owner) are independent | Baseline 942–977, 2169, 2215; B-117 (`20261121230001`) adds replacement/status fields and MGT-169 (`20261130130000`) rejected invoice pointer without changing read policy. Tighten tenant policy. |
| `public.payment_allocations` | payment ID, invoice ID, allocated amount | `tenant_pay_alloc_read: EXISTS (SELECT 1 FROM payments p WHERE p.id=payment_id AND app.is_lease_tenant(p.lease_id))`; parent payment query is subject to RLS; team_read independent | Baseline 980+, 2175–2176; unchanged. Narrow automatically with payment policy. |
| `public.invoices` | bill_to_contact_id, e-invoice carrier/buyer identifiers, invoice identity and balance | `tenant_invoice_read: status <> 'draft' AND app.is_lease_tenant(lease_id)`; team_read and owner_invoice_read independent | Baseline 817–856, 2163; unchanged. Tighten identified bill-to rows; preserve the lease total via an aggregate. |
| `public.invoice_lines` | parent invoice ID and line descriptions/amounts | `tenant_invoice_lines_read: EXISTS (SELECT 1 FROM invoices i WHERE i.id=invoice_id AND i.status<>'draft' AND app.is_lease_tenant(i.lease_id))`; parent invoice query is subject to RLS | Baseline 858+, 2164–2165; automatically follows invoice restriction. |
| `public.contacts` | party contact IDs, contact details, bank_account_last5 | `tenant_contact_self: user_id=auth.uid()`; team_read independent | Baseline 209+, 2154. Already self-only for external tenants. |
| `public.profiles`, `public.identity_documents`, `public.identity_document_photos` | user/contact refs, identity/consent details and photo references | Self profile; documents via `app.is_my_contact(contact_id)` and not deleted; photos through an own non-deleted document. Team branches separate | Baseline, `20261022200000` photo-policy replacement, `20261029130000` staff-document policy replacement. Already subject-scoped. |
| `public.lease_signature_events` | signer row ID, actor, signature trail, IP, agent, details | No tenant SELECT policy; team_read only | Baseline 602+, generic team policy; no later tenant grant/policy. |
| `public.esign_signers` | signer user ID, party_role, email, identity state/time, signed_at; private state JSON | `esign_signers_read`: visible version (RLS), `app.esign_can_read(v.case_id)` and (own signer ID = auth.uid() or management); column grants exclude private state | Core `20261030150900`; policy replaced by `20261031100201`; `20261124110000` limits self-version helpers to tenant/owner, `20261203100000` revokes identity_method column. Already self-only for a tenant. |
| `public.esign_signature_images` | signer ID, handwriting image, document digest, IP, device, agent | `esign_images_read: app.esign_is_management((SELECT case_id FROM esign_versions WHERE id=version_id))` | Core, then `20261031100201`. No tenant reads. |
| `public.esign_audit_events` | actor, evidence payload and hash chain | `esign_audit_read: app.esign_is_management(case_id)` | Core, then `20261031100201`. No tenant reads. |
| `app.esign_audit_summary(uuid)` | signer ID, signed_at, identity step | Case readable AND management or own signer ID with role tenant/owner | `20261031100201` then `20261124110000`; authenticated EXECUTE; public predecessor service-only. Already minimized. |
| `app.prop04_my_consent_records()` | own legacy/e-sign signature IDs, document digests and acceptance dates | Pinned org and same user’s contact/member for legacy signature; current signer user ID and own contact or membership for e-sign | `20261106080000_prop04_consent_records.sql`; authenticated EXECUTE; already subject-scoped. |
| `public.esign_cases`, `public.esign_versions` | case/version status and document bodies/bytes/digests (including final signed PDF); private version state JSON contains per-signer evidence | `app.esign_can_read(id)` / `app.esign_can_read_version(id)`: matching organization context and management, or own tenant/owner signer who is a party of the lease or home today or signed a complete version; version column grants exclude private JSON and void actor details | Core, `20261031100201`, `20261124110000`, `20261203100000`, `20261231235795`. Shared legal document question below. |
| `public.esign_retention_extensions` | case retention dates, no signer fields | `app.esign_can_read(case_id)` | `20261030151600`, `20261031100201`. Disposal tombstones service-only. |
| `public.lease_signed_pdfs` | uploaded shared contract bytes may contain multiple signatures | `tenant_read_signed_pdf: app.tenant_signed_pdf_readable(org_id,lease_id)`; both global/org flags, org/env pin, lease membership | `20261021140000`, `20261030151400`, helper replaced by `20261031100204`. Shared legal document question below. |
| `app.lease_paper_contracts`, `app.lease_paper_contract_files`, `app.b001s3b_paper_view/file` | shared contract metadata/content, uploader | Direct tables and RPCs service-only; app RPC reader validates session, flags, org, active primary/co-tenant or current owner or staff | `20261124120000` and later paper migrations. Shared legal document question below. |
| `public.files` | owner/uploader reference, object path, file metadata (payment proof or signature file may be referenced by protected row) | `portal_files_own_read` own upload; ticket-photo policies for accessible repair tickets; team and restrictive photo policies | Baseline, `20261023150000`, `20261106232000`, `20261107020000`, `20261115120000`. No lease-wide payment-proof/signature-file policy. |
| `public.maintenance_tickets`, `public.ticket_comments/attachments` | reporter contact/user and other repair participants | `tenant_ticket_read: app.can_see_ticket(id)`; current helper admits staff or `app.tenant_owns_ticket` (own reporter/user or a lease ticket with no reported contact and no different active tenant reporter); comment/attachment policies also require non-internal | Baseline, helper replacements in `20261023150000` and `20261030150300`; B-059/B-017 staff/photo restrictive policies. Existing repair audience is preserved. |
| `public.thread_participants`, `public.messages`, `public.message_attachments` | participant contact/member IDs, read timestamps, message sender contact/user and body | `app.in_thread(thread_id)` (own live participation or property announcement); messages additionally not deleted, attachments use parent message | Baseline 1295–1334, 2193–2200. B-019 can add all current parties to the lease thread. Shared communication question below. |
| `public.notifications`, `public.contact_channels`, `public.line_account_links` | recipient/contact IDs, contact identifiers or notification content | Recipient user or own contact; contact channels self by user or contact; account links own contact | Baseline 2201–2205. No lease-wide per-party read. |
| `public.bank_accounts`, `public.payee_account_numbers`, `app.payee_gateway` / `app.m176_gateway` | **destination** account owner contact ref, destination last five digits and bank details, not payer records | `tenant_bank_accounts_read`: show_to_tenants, not archived, own tenant org (unassigned account) or caller tenant of property; additional M176 restrictive policy checks selected payee of a current lease when enabled. Full account table private; service payee gateways check lease/session/flags | Baseline 2177–2180, B-003 `20261031100202`, MGT-176 `20261227090000`. Existing payment instructions are distinct from another tenant's payer information. |
| `public.property_owners` | Owner contact reference and ownership share | `owner_po_read: app.is_my_contact(owner_contact_id)`; team_read separate. No tenant-only read | Baseline 2209. |
| `public.owner_lease_tenants`, `app.owner_lease_tenants()` | tenant contact ID, name, role, phone projection, lease balance | Current property-owner user or org member; not admitted by tenancy alone | Baseline view replaced with invoker view and definer helper in `20261112100000`. Owner path out of scope. |
| `public.tenant_lease_picker`, `app.my_tenant_leases()` | lease, firm/property/room labels, thread ID; no other party contact/ref, payment or signature rows | Active or pending-signature lease joined to caller's own unarchived contact | Baseline 2277–2295; `20261030150500` explicit helper EXECUTE, `20261112100000` security-invoker view. |
| `app.lease_party_intents`, `app.lease_party_intent_versions`, `app.b089_read` | Intent answerer contact/user, name, response and time | Direct tables and RPC service-only; tenant application reader authenticates an unarchived primary/co-tenant on the exact lease, reads its tenant-side shared intent; another party gets a masked answerer name and no contact id (PLT-60-AC14f-3, masked in `src/server/b089-tenant-intent.ts`) | `20261127130000` then `20261128110000`. Shared intent question below. |
| `app.is_lease_tenant(uuid)`, `app.is_my_contact(uuid)`, `app.my_contact_ids()` | membership/ownership predicate and own contact IDs only | Own unarchived contact (lease helper only checks membership, with no row-specific identity) | Baseline 1982–1995; explicit grants `20261030150500`. Preserve helper semantics for repair/lease features. |

Other reviewed payment paths: bank transactions, matching suggestions, ledger
entries/transactions, meter readings, deliveries and invitations have staff reads only; no tenant SELECT
policy grants access to their per-party columns. B-117 report captures/changes,
B-086 screenshot intents and links, B-011 receipt tables and history, B-076
record history and MGT-176 attributions are private or service-only. The
authenticated B-010 payment collector/confirmation and B-014 collectors
gate on transaction-authorized staff/owner context or allowed staff roles
(`20261227090000`); B-010 payment command lookup/status additionally gate on the acting staff
member and their own request key. B-062 pending report/actor readers gate on exact
current collecting owner or staff (`20261230090000`). Payee account details
are a distinct authorized destination-account gateway (B-003, MGT-176), not
payer details. B-086's current service screenshot reader (`20261231130000`)
requires the tenant's own report for its tenant branch; B-011 refund proofs
and receipt details use staff-only gateways. The B-011 tenant settlement
view (`20261216090000`) is lease-scoped and returns lease settlement totals,
line evidence and refund/top-up amounts/dates, with staff actor/source
identifiers stripped from portal evidence. It has no structured payer
contact or payer reference in those portal refund/top-up projections.
The public predecessor `tenant_payee_account` and legacy
`line_lease_picker` have had portal EXECUTE revoked. The newer
`app.statement_document` reader is a staff/current-owner gateway, not a
tenant-signature/payment reader. Management agreements, owner statements,
and owner-only expenses have no lease-tenant-specific read policy. Lease
charges and utility allocation lines have lease-level billing conditions
and no structured payer/contact reference or rent-share column. User-entered
free text in lease notes, invoice descriptions and shared artifacts was
not inspected.

## Verification contract

Spec-Change: this document, implementing Ron's 2026-12-19 ruling. The
previous co-tenant payment history test explicitly expected the other
party's raw payment row to be visible. It now expects zero rows. PR-043's
historic full-source and SQL parity comparisons replay the exact F20
expected edits against their legacy reference source; the comparisons
still cover every query and result, including the flag-OFF paths. The
disposable RLS test is registered in an explicit after-base batch.

## Application dependencies

- `tenantLeaseMoney`, `tenantPaymentHistory`, `tenantHomeRead`,
  `tenantPayRead`: invoice summaries and own bill details; pending report totals
  and latest-own rejection admission previously relied on broad payment RLS.
  Use an authenticated lease-scoped aggregate for the total and report limit.
- `recordPayment` / B-087: the write guard must still count the whole lease
  under the existing advisory lock, including a co-tenant's pending reports.
- Legacy `EsignFlow.list` reads all signers using service authority, and returns
  each participant's role/status. For tenant views return the caller's signer's
  status only. The v3 signer view already returns the caller's step and identity
  facts; the staff view returns the complete roster.
- Lease-PDF source joins contacts through lease parties under authenticated RLS;
  the tenant sees their own name, while staff can produce the full lease.
- The repair, owner and assigned-vendor phone paths have independent
  authorization and are outside the policy changes.

## Open questions

- **Shared executed contracts and pre-sign documents.** Existing legal document
  review/download flows deliberately deliver the same immutable contract to
  signers (legacy signed PDFs, e-sign original/final PDF, 3.0 paper files).
  These may contain other parties' names and signatures, and redacting bytes
  would change the document/digest that was signed. Ron must decide how his
  four-item ruling applies to these legal artifacts and associated document
  metadata. Per-signer rows/status are independent of this decision.
- **Shared lease conversation.** B-019 creates one thread with every current
  party, and the messages screen intentionally renders the thread conversation.
  The participant roster exposes contact refs and read metadata to participants;
  message text can contain personal details or payment references. Decide whether
  the shared thread is allowed, or whether separate communications are needed.
  Changing the shared portal policies may also affect owner/vendor participants.
- **Shared lease renewal intent.** The B-089/B-071 tenant reader currently
  returns the other answerer's name/contact and response, and the tenant
  intent screen explicitly names the responding co-tenant. Decide whether
  the shared response remains visible and how to present it anonymously.
  This feature has its own interaction and edit-authority design; its
  service-only gateway is outside the four raw read-policy changes.
- **Repair audience.** The ruling permits sharing repair tickets. Current
  `app.tenant_owns_ticket` admits a shared unassigned lease ticket but limits
  tickets explicitly reported by another tenant. Expanding that audience
  would also affect photo/notification gates that reuse this helper and
  requires a separate product decision.
- **Owner and vendor visibility.** The existing owner view/helper has a
  property-level phone predicate (or staff membership), while app-level views
  apply their separate privacy settings. The audit ruling requires both settings
  for owner phone access. Any discrepancy in that owner path requires a separate
  decision because this PR must leave owner/vendor visibility rules alone.
- **Legacy signing write path.** `signLeaseOn` in `src/server/domain.ts`
  executes as service role and selects the first pending tenant signature
  unless it is the sandbox simulation path. The F20 row-read policies do
  not constrain that server write. Its per-contact signing/activation
  semantics need a separate signing review.
- **Lease-level waiting totals.** The B-087 duplicate guard and existing v3
  waiting/remaining display depend on the lease-wide submitted amount. The
  aggregate is used for the lease balance/reportability and contains no payer
  IDs or references. Confirm whether the existing waiting-amount label itself
  should be changed in a subsequent UX decision.
