// Copy the migration files this branch adds or changes versus main into the
// staging artifact, and say whether each change is add-only.
// Add-only: new columns, defaults, triggers, or functions. A NOT NULL, a new
// constraint, a rewrite of existing behavior, or a privilege change is not.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { classifyMigration } from "./migration-classification.mjs";
import { migrationNotes } from "./migration-notes.mjs";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.resolve(process.argv[2] ?? path.join(root, "pr-migrations"));
const base = "2bedb895306726310252aac26f742baeaa6f3ea9";

/** Do not add to this list: write supabase/migration-notes/<name>.json instead. Modified files are classified from their diff. */
const added = {
  "supabase/migrations/20261231235220_helper_ai_spend.sql": {
    addOnly: false,
    reason: "PLT-42-AC1 (Ron 2026-12-22, one staging test): one new private table (RLS on, no client grants) with time, tokens, cost and a result code per AI call, and two SECURITY DEFINER gateways for service_role that enforce the US$1 cap. No existing object, grant, policy, trigger or data changes.",
  },
  "supabase/migrations/20261231235210_helper_repair_drafts.sql": {
    addOnly: false,
    reason: "PLT-60-AC5…AC8 / PLT-62-AC1 / PLT-69 (Ron 2026-12-22, one staging test): six new private tables (RLS on, no client grants) for consent, repair drafts, their short-lived message copies, one-tap handles, quiet times and the hashes of unsent messages; new SECURITY DEFINER gateways, service_role only except four for the signed-in tenant's own row (auth.uid() under the pinned company). Replaces the bodies of app.helper_group_left and app.helper_purge from 20261231235200 with the same signature, owner and grants. No other existing object, grant, policy, trigger or data changes.",
  },
  "supabase/migrations/20261231235200_helper_group_foundation.sql": {
    addOnly: false,
    reason: "PLT-60-AC5 / PLT-65-AC1 (Ron 2026-12-22, one staging test): three new private tables (RLS on, no client grants) and new SECURITY DEFINER gateways for the LINE group link and urgent items; service_role only, except the urgent list and take for authenticated managers (app.has_role under the pinned company). OFF without the company flag and a prepared row. No existing object, grant, policy, trigger or data changes.",
  },
  "supabase/migrations/20261231234990_imported_paper_void.sql": {
    addOnly: false,
    reason: "MGT-158-AC25 (CoS 2026-12-22): replaces app.b001s3b_paper_void so an admin can also void the paper file on an imported lease, which stays imported. Same signature, SECURITY DEFINER, search_path, owner and grants; the body before is checked by hash. No table, data or flag change.",
  },
  "supabase/migrations/20261231234940_plt75_return_seal.sql": {
    addOnly: false,
    reason: "PLT-75-AC7: nullable sealed invitation, partial unique index and invoker trigger for cleanup on verification or consumption. No client grant or backfill.",
  },
  "supabase/migrations/20261231234930_mgt188_voided_signing_first_period.sql": {
    addOnly: false,
    reason: "MGT-188-AC6: replaces the B-056 first-period capture function. Only signatures and images on voided versions stop blocking recapture. Existing ownership, grants, search path and locks are preserved.",
  },
  "supabase/migrations/20261231234900_mgt190_cancel_retention.sql": {
    addOnly: false,
    reason: "MGT-190: service-only eligibility, cancellation retention triggers and historical case metadata repair. Preserves evidence and disposal holds.",
  },
  "supabase/migrations/20261231234600_line_entry_expiry.sql": {
    addOnly: false,
    reason: "PLT-34-AC4 (CoS 12/22): replace app.b033_unified_enabled without its fixed 2027-01-01 end date; the setting's own expires_at still ends the shared LINE entry. Same signature, SECURITY DEFINER and search_path; no grant, table, policy, trigger, data or flag change.",
  },
  "supabase/migrations/20261231234500_b3_vendor_direct_decline.sql": {
    addOnly: false,
    reason: "N2 / MGT-150, MGT-149: replace the staff turn reader to include direct declines of the active job. Same service-only privileges and no writes.",
  },
  "supabase/migrations/20261231235300_electricity_stays.sql": {
    addOnly: false,
    reason: "Electricity after a lease's end date (CoS 12/22): one new STABLE SECURITY DEFINER reader app.electricity_stays, bound to the caller through app.has_role; EXECUTE for authenticated/service_role only. It writes nothing and changes no existing object.",
  },
  "supabase/migrations/20261231234970_first_open_month.sql": {
    addOnly: false,
    reason: "MGT-198-AC4 / CoS 2026-12-22: one private guard row per company and three role-checked functions: the lock, the first open month of an owner, and the same answer read-only. Function and privilege review required. No backfill or flag change.",
  },
  "supabase/migrations/20261231234960_mgt185a_deposit_hold.sql": {
    addOnly: false,
    reason: "MGT-185a part 1 changes deposit billing and signing, backfills unbilled leases and unanswered deposits, indexes unit history, adds private triggers and updates the full-bill writer, both planners and their digest helper.",
  },
  "supabase/migrations/20261231233000_b074_can_record_money.sql": {
    addOnly: false,
    reason: "B-074 / MGT-143-AC4 (CoS 12/21): one new STABLE SECURITY DEFINER boolean app.b074_can_record_money for the staff record-money list, bound to the caller through app.has_role. REVOKE from PUBLIC/anon and EXECUTE for authenticated/service_role change privileges on the new function only. No trigger, table, policy, existing function, existing grant, backfill or flag change.",
  },
  "supabase/migrations/20261231234000_b014_statement_actors.sql": {
    addOnly: false,
    reason: "B-014 / OWN-38-AC7: new SECURITY DEFINER app.b014_statement_actors_for with authenticated EXECUTE and the existing version visibility predicate. Privacy and migration review required. No existing grant or data changes.",
  },
  "supabase/migrations/20261231232000_o_phone_current_owner.sql": {
    addOnly: false,
    reason: "O_PHONE_CURRENT_OWNER replaces app.owner_lease_tenants() to restrict owner lease and phone access to current ownership while preserving member access and grants.",
  },
  "supabase/migrations/20261231231000_b042b_room_type_unspecified.sql": {
    addOnly: true,
    reason: "B-042b / MGT-80-AC3, OQ-B042-08: one new room_type enum value 'unspecified' for rooms created without a 房型. No default, backfill, constraint, grant or flag change; nothing in the file uses the value.",
  },
  "supabase/migrations/20261231225000_pgcrypto_core_hash.sql": {
    addOnly: false,
    reason: "Pin-30 stop 2026-12-20: Supabase keeps pgcrypto in `extensions`, so nine plpgsql bodies calling public.digest/public.gen_random_bytes raise 42883 when run. Replaces only those calls with core sha256(convert_to(...,'UTF8')) and a gen_random_uuid() token, md5-pinned preflight per body; owner, ACL and config unchanged. No backfill or flag change.",
  },
  "supabase/migrations/20261231220000_owner_payment_reminder_settle_once.sql": {
    addOnly: false,
    reason: "OPR-AC5 replaces the service-only settlement function to remove a payment FK lock inversion. No backfill or flag change.",
  },
  "supabase/migrations/20261231230000_owner_payment_reminder_reported_due.sql": {
    addOnly: false,
    reason: "OPR-AC1_REPORT_TIME / RD-08: new SECURITY DEFINER lookup for one untouched reported stage. REVOKE and service_role EXECUTE change privileges. No table access, backfill or flag activation.",
  },
  "supabase/migrations/20261231216000_owner_payment_reminder_send.sql": {
    addOnly: false,
    reason: "OPR-AC1–AC6 / RD-08: scoped LINE context and shared quota hold; hash-pinned finish settles the hold with the existing stage outcome. Three nullable columns with a consistency check. No new flags, backfill, historical sends or Email fallback.",
  },
  "supabase/migrations/20261231215000_f25_id_consent_row.sql": {
    addOnly: false,
    reason: "F25 / TEN-02: append-only ID-upload consent evidence with ADR-112 scoped reader and validated service-only append. Evidence survives photo purge; no evidence disposal, backfill or flag activation.",
  },
  "supabase/migrations/20261231214000_f21_audited_account_read.sql": {
    addOnly: false,
    reason: "Legal audit F21 builds on J2's disclosure audit. Pins gateway bodies, centralizes account projections, bounds and repairs cached suffixes with a verified display limit, retires the historical reader and enforces effective settings permission. No flag activation or outbound.",
  },
  "supabase/migrations/20261231213000_f14_line_event_allowlist.sql": {
    addOnly: false,
    reason: "F14 / Round 53 AC14: creates privileged f14_suppress_line_claim, f14_suppress_repair_queue, f14_suppress_handoff_queue, f14_suppress_expiring_pushes, f14_b120_pending, f14_email_fallback_scope, f14_suppress_delivery_attempt and the scoped b120_pending_line overload, plus private f14_reservation_allowed and b120_close_stale_repairs; replaces b033_push_expire, b038_repair_claim, b038_repair_claim_line, b120_expire, b120_legacy_email_allowed and b028_claim_manual; extends B-028 attempt/claim checks for skipped:preference and changes EXECUTE grants. RULES.md rule 12 requires Ron migration GO.",
  },
  "supabase/migrations/20261231212000_applicant_retention_purge.sql": {
    addOnly: false,
    reason: "F01 / Ron and CoS 2026-12-19: new functions including a SECURITY DEFINER purge gateway and GRANT/REVOKE; Ron migration GO required under RULES.md §12. Applying the migration does not purge or backfill historical rows.",
  },
  "supabase/migrations/20261231211100_f12_consent_retention_validate.sql": {
    addOnly: false,
    reason: "F12 / decision 7A: validates the replacement FK and retention shape in a separate transaction and builds the partial detached-candidate index.",
  },
  "supabase/migrations/20261231211000_f12_consent_retention.sql": {
    addOnly: false,
    reason: "F12 / Ron 2026-12-19 decision 7A. f12ret owns retention and depends on F24 from la-consent for representative names. Replaces the partner consent organization FK with ON DELETE SET NULL NOT VALID, retains the original company ID without a company-name snapshot, adjusts the shape and legacy attestation constraints and append-only guard, and creates a default-OFF service-only gateway for reduction at organization deletion and deletion after five years. No migration-time evidence deletion or historical row rewrite.",
  },
  "supabase/migrations/20261231209000_f18_case_share_tighten.sql": {
    addOnly: false,
    reason: "F18 / Ron 2026-12-19 decision A: backfills fixed case-share deadlines capped at the previous expiry, requires the deadline on new links, and replaces the expiry, creation, staff revoke and public summary functions. Existing grants and photo/document admission are preserved.",
  },
  "supabase/migrations/20261231208000_f20_cotenant_privacy.sql": {
    addOnly: false,
    reason: "F20 / Ron 2026-12-19: narrows tenant-party, signature, payment and addressed invoice policies, and grants an authenticated lease-scoped aggregate. Existing staff and owner/vendor policies remain intact.",
  },
  "supabase/migrations/20261231207000_f15_fixed_notification_templates.sql": {
    addOnly: false,
    reason: "F15: replace scoped outbound copy gateways with controlled repair categories; no flag or data changes.",
  },
  "supabase/migrations/20261231205000_f09_id_audit_minimize.sql": {
    addOnly: false,
    reason: "F09 / privacy v2.1 §4.3.5: minimize ID audit inserts and document-specific history on purge or deletion; preserve event rows and non-ID append-only guard. Separate GO for historical cleanup; no migration backfill or flag activation.",
  },
  "supabase/migrations/20261231204500_privacy_e_esign_dispose.sql": {
    addOnly: false,
    reason: "Privacy E: not add-only because it backfills existing case retention metadata to five years after actual tenancy end (infinity for unconfirmed ends), replaces retention and immutability triggers and existing disposal functions, and changes function EXECUTE privileges. Adds nullable evidence counts to disposal receipts and a service-only aggregate batch function; internal helpers have no API-role EXECUTE. Disposal excludes invitation-linked cases and deletes eligible evidence only on execution behind the existing esign_disposal_enabled flag. No deletion during migration, flag activation or outbound change.",
  },
  "supabase/migrations/20261231204000_privacy_id_retention_clock.sql": {
    addOnly: false,
    reason: "Privacy F06/F07: revision upload retention and fail-closed lease origin; no data backfill.",
  },
  "supabase/migrations/20261231203000_id_photo_consent_audit.sql": {
    addOnly: false,
    reason: "Legal audit F02/F03: private RLS acknowledgement table scoped to user, lease and notice hash; scoped immutable access-audit trigger on audit_log. No flag or outbound change.",
  },
  "supabase/migrations/20261231202000_b120_visit_handoff.sql": {
    addOnly: false,
    reason: "PLT-55-AC1: admit tenant visit questions to existing B-120 handoff delivery.",
  },
  "supabase/migrations/20261231201000_b062_owner_payment_records.sql": {
    addOnly: true,
    reason: "OWN-38-AC7 scoped read-only confirmation history gateway.",
  },
  "supabase/migrations/20261231200000_payment_rejected_line.sql": {
    addOnly: false,
    reason: "TEN-53 / PLT-55: extends existing B120 result delivery and kind constraint for staff rejection; no flag activation or backfill.",
  },
  "supabase/migrations/20261231197000_notify_switch_channels.sql": {
    addOnly: true,
    reason: "PLT-55-AC10/12: adds the service-only app.b120_self_channels (read own channels, record LINE opt-in) for the 通知 pages; reuses the PR 1 self-identity resolver, takes no client contact or role inputs.",
  },
  "supabase/migrations/20261231196000_b120_pending_line.sql": {
    addOnly: false,
    reason: "Gate 4B MED2: private RLS continuation and service-only scoped LINE discovery; no delivery mutations or legacy gateway changes.",
  },
  "supabase/migrations/20261231195000_property_address_display_backfill.sql": {
    addOnly: false,
    reason: "Backfills missing cached property address lines from existing structured address parts; retains normal audit and address-key synchronization triggers.",
  },
  "supabase/migrations/20261231189000_b136_status_suppressed.sql": {
    addOnly: false,
    reason: "PLT-55-AC11: dated B136 status reports durable preference suppression; existing overload ACL and owner preserved.",
  },
  "supabase/migrations/20261231188000_notify_switch_gates.sql": {
    addOnly: false,
    reason: "PLT-55-AC8/9/11/14: exact contact delivery gates, durable suppression, and fallback rechecks.",
  },
  "supabase/migrations/20261231187000_notify_switch_prefs.sql": {
    addOnly: false,
    reason: "PLT-55-AC8/9/11/13: service-only self preference gateways and private identity resolver, exact contact mapping and transactional audit. No table, flag activation or sender changes.",
  },
  "supabase/migrations/20261231186000_b136_status_dates.sql": {
    addOnly: false,
    reason: "MGT-181: creates a SECURITY DEFINER B136 status overload with admission/source dates and accepted timestamps, revokes its execute privileges, grants execution to service_role, and aligns its owner with the legacy function. These function and privilege changes require non-add-only classification. The four-argument function and its ACLs remain unchanged. No constraints, triggers, data, flag or outbound changes.",
  },
  "supabase/migrations/20261231184000_owner_payment_reminders.sql": {
    addOnly: false,
    reason: "OPR-AC1–AC6: private RLS schedule, payment lifecycle trigger, default-OFF setting and restricted claim/final-authorization gateways. No outbound transport or backfill.",
  },
  "supabase/migrations/20261231183000_privacy_d_lease_expiry.sql": {
    addOnly: false,
    reason: "Privacy D: creates a SECURITY DEFINER contractual lease expiry function with pinned search_path, revokes EXECUTE from PUBLIC and client roles, and grants EXECUTE only to service_role. Backfills eligible active leases to ended using known contractual provenance and departure evidence, with the existing retention trigger refreshing cached dates. No new constraints or triggers, flag changes or outbound change. Ron exact-SHA GO required.",
  },
  "supabase/migrations/20261231182000_b038_truthful_repair_outcome.sql": {
    addOnly: false,
    reason: "B-038 PR 4A: replaces and validates the repair push outcome constraint to admit skipped_no_recipient, creates the restricted claim function, replaces the completion function, and revokes and grants their EXECUTE privileges for service-only access. The functions change claim, expiry, retry and Email fallback behavior, including reservation and delivery bookkeeping. No historical backfill or flag activation.",
  },
  "supabase/migrations/20261231181500_privacy_ik_contact_audit.sql": {
    addOnly: false,
    reason: "Privacy I/K: replaces the private contact audit trigger and MGT-76 phone history reader, adds two private masking/projection helpers, and scrubs historical generic contact and LINE link/channel snapshots under a transactional audit table lock. Preserves masked phone history, event metadata and existing ACLs. Requires Ron exact-SHA GO.",
  },
  "supabase/migrations/20261231181000_privacy_j2_payee_audit.sql": {
    addOnly: false,
    reason: "Privacy J2 / TEN-06: adds nullable bank code and name audit columns with CHECK constraints and a private SECURITY DEFINER insert trigger that snapshots scoped bank metadata while suppressing full account digits. Adds a private MGT-176 implementation with EXECUTE revoked from public and API roles, and replaces the existing MGT-176 and payee gateways to require an atomic audit event for full tenant account disclosure and correlate delegated reads to one attempt. Historical audit metadata remains NULL without backfill; no flag activation or outbound change.",
  },
  "supabase/migrations/20261231180000_b137_line_recipient.sql": {
    addOnly: false,
    reason: "B-137 P0 option A (Ron 2.a, hub #383): new private RLS recipient table, service-only scoped gateways and purge triggers on existing link, identity, contact, vendor account, membership and owner tables. No legacy read or backfill, no flag change or outbound activation.",
  },
  "supabase/migrations/20261231140000_j32_a1_set_based_full_bill_plan.sql": {
    addOnly: false,
    reason: "J3.2 A1 / MGT-169-AC6 and MGT-170: adds a private set-based planner and replaces the preview's planning query. Issuance still recomputes the digest through the scalar planner. No data rewrite or flag change.",
  },
  "supabase/migrations/20261231170100_privacy_f_validate.sql": {
    addOnly: false,
    reason: "Privacy F: validates the replacement consent subject foreign key in a separate transaction after the initial DDL locks are released.",
  },
  "supabase/migrations/20261231170000_privacy_f_consent_retention.sql": {
    addOnly: false,
    reason: "Privacy F: replaces the consent subject foreign key with ON DELETE SET NULL NOT VALID, makes user_id nullable, and changes the append-only guard to admit only FK detachment. Linked inserts still require an auth user. Retained events keep their existing ID and payload.",
  },
  "supabase/migrations/20261231130000_stmt_v1b_version_details.sql": {
    addOnly: false,
    reason: "STMT-V1b-1 / MGT-27, OWN-02: immutable private RLS detail, scoped reader and B086 owner source binding. New corrections require matching detail at commit. Deploy with the new writer. No historical backfill, flag or delivery change.",
  },
  "supabase/migrations/20261231120000_b3_staff_proxy_decline.sql": {
    addOnly: false,
    reason: "MGT-150 / MGT-149 Q-M2: replaces the staff repair turn reader to recognize a current proxy decline before counting and paging. Existing service-only ACLs and business writes are unchanged.",
  },
  "supabase/migrations/20261231100000_calc_s1_statement_offsets.sql": {
    addOnly: false,
    reason: "CALC-S1 / MGT-62-AC1…5: private append-only RLS history with new constraints and an authenticated staff-only current-version reader. No existing grants, closing checks, flags or historical amounts changed.",
  },
  "supabase/migrations/20261231110000_calc_s1_payment_allocations_invoice_idx.sql": {
    addOnly: true,
    reason: "CALC-S1 / #523: one non-unique index on payment_allocations (org_id, invoice_id) for prior invoice consumption. No constraints, data or privilege changes.",
  },
  "supabase/migrations/20261231090000_rm_reopen.sql": {
    addOnly: false,
    reason: "Spec-Change: CoS 2026-12-11 RM-REOPEN bell and expired-link rulings (a) and (b). MGT-146-AC3/4/5, VEN-29-AC2/5 and PLT-55-AC5. MD5-pinned B097, B120/F1 and B064 changes use the existing center and delivery paths for the initial reopen. A private deferred dispatch trigger admits a bell-only event for a same-contact post-reopen job and preserves one immutable event per completion. The staff reader reports link availability and the vendor reader returns the latest eligible reopen with the property timezone. Keeps the shared B-062 source hook, the tenant visit logic and existing function ACLs. No backfill, flag activation or new outbound sender.",
  },
  "supabase/migrations/20261229090000_b120_f1_bell_center.sql": {
    addOnly: false,
    reason: "B120-F1 / PLT-55-AC5, OWN-29 and J7.5 (Design 2026-12-09): replace hash-pinned private b120_bell_emit to remove outbound flag from center admission; VEN-16 late B026 claim: hash-pinned b120_recipient_current allows an originally NULL-principal dispatch bell only through the current B064-authorized same job/account, never for outbound; after B026 rebind the replacement must claim and receive explicit job-link correction. Preserve brand, source, actor and job checks, private ACL, payment bell ownership, delivery-row/epoch gates and immutable snapshots. No backfill, flag activation or outbound admission/eligibility change.",
  },
  "supabase/migrations/20261229120000_calc1_owner_direct_rent.sql": {
    addOnly: false,
    reason: "CALC-1b / MGT-60-AC2-AC3 (Design 2026-12-10, CoS tier 2): one nullable bigint column owner_statements.direct_rent_minor with a new CHECK (>= 0), so not add-only by the header rule; every existing row is NULL and passes it holding a newly issued original's informational 屋主直收 rent; NULL for historical rows (unknown, never backfilled); not part of the closing CHECK; no grants, functions or data changes.",
  },
  "supabase/migrations/20261230090000_b062_owner_payments.sql": {
    addOnly: false,
    reason: "B-062 O-PAY S1 / OWN-38-AC1…AC9 (MGT-176-AC3, MGT-169-AC1…AC4): replaces app.b010_emit_quiet_rejection(uuid,uuid) for the selected collecting owner and immutable rejection actor capture, and app.b120_source_hook() to skip handoff for the admitted quiet owner confirmation (AC6); ALTER TABLE app.b010_payment_contexts adds the payment-specific quiet marker. New scoped gateways, private RLS actor table and owner_proxy_confirm flag seeded OFF. No backfill, flag activation or outbound.",
  },
  "supabase/migrations/20261226090000_mgt169_reject_v2.sql": {
    addOnly: false,
    reason: "MGT-169 / TEN-53-AC7, CoS 2026-12-09: narrow authenticated quiet-rejection result emitter (existing source metadata, same transaction/actor/org/lease requirement) and B-037 discovery/claim exclude the in-app-only marker. No table, data, flag activation or outbound change; current non-quiet gateway untouched.",
  },
  "supabase/migrations/20261227090000_mgt176_payee_s1.sql": {
    addOnly: false,
    reason: "MGT-176 Round 46: private immutable selection history and current lease account changes, default-OFF org flag, lease inheritance, service-only gateway and private immutable confirmed-payment attribution with B-010/B-014 readers; current-account lookup for awaiting payments. No activation or outbound.",
  },
  "supabase/migrations/20261219090000_b094_owner_renewal_r2.sql": {
    addOnly: false,
    reason: "B-094 RO-RENEW R2 / OWN-36-AC1 lower-rent question (Design hub #350): replaces existing functions (b094_renewal_enabled, b071_snapshot, b071_save_renewal_terms, b094_owner_renewal_home, the 8-argument b094_owner_renewal_answer kept as a compatibility wrapper) and adds b094_asks_owner and a 9-argument service-only answer gateway (search_path pg_catalog, pg_temp; no anon or authenticated EXECUTE). No table, data or flag change; no outbound.",
  },
  "supabase/migrations/20261216090000_mgt170_postlease_electricity.sql": {
    addOnly: false,
    reason: "MGT-170 / Round 37: ALTER TABLE constraints and link column, new foreign keys and unique index, replaced existing functions, and new trigger on public.invoice_lines. No flag activation or outbound.",
  },
  "supabase/migrations/20261210090000_b074_photo_repair.sql": {
    addOnly: true,
    reason: "B-074 A3 / MGT-143-AC3: one new private request-receipt table (RLS on, no client grants), two new SECURITY DEFINER receipt functions (EXECUTE to authenticated and service_role, called inside the staff createTicket transaction) and the new flag photo_repair_v1 seeded OFF with ON CONFLICT DO NOTHING. No existing object, grant, policy or data changes; no outbound.",
  },
  "supabase/migrations/20261215100000_j32_bill_history.sql": {
    addOnly: false,
    reason: "MGT-136-AC1 (hub #336): replaces record history gateway and bill audit readiness, adds service-only batch marks. No table, policy, seed, flag activation or data change; no outbound.",
  },
  "supabase/migrations/20261215090000_j32_c_deposit.sql": {
    addOnly: false,
    reason: "J3.2 C / MGT-169-AC6: sourced deposit receipts, private invoice decisions, deferred paid/reversal guard, shared B-011 receipt core and effective flag preflight. MGT-170 readiness false; no flag changes or outbound.",
  },
  "supabase/migrations/20261212110000_j32_electricity_registration.sql": {
    addOnly: false,
    reason: "J3 step 2 S2b / MGT-169-AC6 amended, Q7, Q13: private append-only RLS electricity withdrawal records, a private withdraw helper and the service-only registration gateway app.j32_electricity_sync (confirm registers instead of invoicing only when full_bill_v1 is ON, which is seeded OFF; release and void withdraw unbilled registrations). CREATE OR REPLACE of the S1 trigger function app.j32_registration_append_only (same signature, owner, ACL and search path) to admit only a DELETE recorded as a withdrawal in the same transaction and not consumed by any bill line. No other existing object, grant, policy or data changes; no outbound.",
  },
  "supabase/migrations/20261212100000_j32_full_bill_issue.sql": {
    addOnly: true,
    reason: "J3 step 2 S2a / MGT-169-AC6 amended, AC7: private append-only RLS issue receipts (occurrences and commands), private helpers and the service-only complete-bill issue command behind billing_previews, monthly_rent_posting and full_bill_v1 (OFF). No existing object, grant, policy or data changes; no activation or outbound; nothing calls it yet.",
  },
  "supabase/migrations/20261212090000_j32_full_bill_plan.sql": {
    addOnly: true,
    reason: "J3 step 2 S1 / MGT-169-AC6 amended: seed full_bill_v1 OFF, add private append-only RLS electricity registration snapshots and private SQL planner helpers, plus service-only read-only preview gateway. No existing object, grant, policy or data changes; no activation or outbound.",
  },
  "supabase/migrations/20261218090000_plt59_liff_handoff.sql": {
    addOnly: false,
    reason: "PLT-59 fix 2: additive private handoff history, composite invitation FK support and explicit RLS/privileges. No data rewrite, functions, RPC, flag activation or outbound.",
  },
  "supabase/migrations/20261214090000_plt59_email_code.sql": {
    addOnly: false,
    reason: "PLT-59 PR 2 AC1-AC6: private hash-only challenge/send history table, new constraints and explicit service-only privileges with RLS. No new functions, RPC, backfill, flag activation or production send bypass.",
  },
  "supabase/migrations/20261223090000_b010_f1_panel.sql": {
    addOnly: false,
    reason: "B-010-F1 / MGT-120-AC9…AC11: read-only SECURITY DEFINER helpers (owner display name for the confirm panel, persisted proxy audit) gated on payment_results_v2, staff role and pay.record, pinned search_path, authenticated-only EXECUTE; a nullable actor_role column on app.b010_payment_confirmations filled by a BEFORE INSERT trigger from the current confirmation context. No table grant change, backfill, flag activation or outbound.",
  },
  "supabase/migrations/20261221090000_oq116_b009_integrity.sql": {
    addOnly: false,
    reason: "GO F1 fix PR (CoS 12/08) OQ-116 / B-009: CREATE OR REPLACE app.b010_record_confirmation with the identical signature, SECURITY DEFINER, search_path and grants, authorizing before transition validation; replace the b009_decisions request-pair CHECK so request_digest IS NOT NULL is also required (0 violating rows on staging). No data rewrite, backfill, flag activation or outbound.",
  },
  "supabase/migrations/20261220090000_mgt172_room_resend.sql": {
    addOnly: false,
    reason: "MGT-174-AC2 / MGT-172: replace the existing claim body to admit valid vacant room/unit invitations and include their targets in the digest. Preserve the signature, lease/owner digest, actor gates, reservation semantics and authenticated-only ACL. No flag activation or outbound.",
  },
  "supabase/migrations/20261217090000_mgt172_room_invite.sql": {
    addOnly: false,
    reason: "MGT-172 AC2/AC5/AC7/AC10: additive invitation room/unit FKs and exactly-one target CHECK (validates existing tenant rows); preserves the existing invitation RLS and pending index. Default-OFF room_invite_v1 registration. Two private service-only receipt/delivery tables with forced RLS, three scoped SECURITY DEFINER read helpers with pinned search_path and service_role-only EXECUTE. No data rewrite, outbound activation or existing ACL expansion.",
  },
  "supabase/migrations/20261213090000_plt59_line_join.sql": {
    addOnly: true,
    reason: "PLT-59 PR 1 / AC0/AC7, CoS 12/06 guard: registers only the default-OFF plt59_line_join platform setting with exactly enabled=false and allowed_org_ids=[], no expires_at, ON CONFLICT DO NOTHING. Missing expiry fails closed even if enabled alone is flipped; activation must write enabled, allowed_org_ids and a future expires_at together. No existing-row rewrite, schema, constraint, privilege, flag activation or outbound change. Ordered after J3.2 S1 20261212090000_j32_full_bill_plan.sql.",
  },
  "supabase/migrations/20261211090000_b094_owner_renewal.sql": {
    addOnly: true,
    reason: "B-094 RO-RENEW R1 / OWN-36-AC1…AC3: the new flag owner_renewal_v1 seeded OFF with ON CONFLICT DO NOTHING; two new private SECURITY DEFINER helpers (no EXECUTE for any role) and two new service-only SECURITY DEFINER gateways (search_path pg_catalog, pg_temp): the owner's renewal question and notices for 首頁, and the owner's answer written into the existing B-071 owner intent stream (source owner_app). No existing object, grant, policy or data changes; no outbound.",
  },
  "supabase/migrations/20261207090000_b119_proxy_evidence.sql": {
    addOnly: false,
    reason: "B-119 B2 / MGT-152-AC4-AC5, CoS 12/05: a new private bucket and private upload-intent table for the optional proxy-acceptance screenshot, a new FK and partial unique index on the B1 event file column, widened storage-GC tombstone path/reason checks, and a replacement of the B1 proxy-acceptance command that adds an optional defaulted file argument (B1 calls and replays unchanged). No backfill, no flag activation, no outbound delivery.",
  },
  "supabase/migrations/20261206090000_b119_proxy_acceptance.sql": {
    addOnly: false,
    reason: "B-119 B1 / MGT-152-AC4-AC6, CoS 12/05: new default-OFF org flag vendor_proxy_acceptance, two private immutable tables (proxy events, request receipts), new nullable/defaulted provenance columns and a guard trigger on the B-105 decision table, and a replacement of app.b105_vendor_decide that adds only the Q-M2 supersede branch. No backfill, no flag activation, no outbound delivery.",
  },
  "supabase/migrations/20261209090000_j7_report_notice.sql": {
    addOnly: false,
    reason: "J7 step 5 / OWN-29, MGT-26: extend B-120 handoff and bell kind/source checks for an owner report bell row, replace hash-pinned B-120 producers and center readers, add three internal no-grant helpers, and hook owner report issue and version inserts. Bell only (no delivery row, no LINE or Email); reuse current flags; no backfill, flag activation or privilege change.",
  },
  "supabase/migrations/20261208100000_b119_vendor_read.sql": {
    addOnly: false,
    reason: "B-119 B4 / MGT-152-AC4: replace the hash-pinned app.b105_vendor_case read to add a `proxy` date only while a staff-proxy acceptance is in force; no new privilege, flag or backfill.",
  },
  "supabase/migrations/20261208090000_b119_vendor_notice.sql": {
    addOnly: false,
    reason: "B-119 B4 / MGT-152-AC4, PLT-55-AC1: extend B-120 handoff and bell kind/source checks, replace hash-pinned notification producers and readers, and hook the existing proxy acceptance event. Reuse current flags, claims and copy; no backfill, flag activation or privilege change.",
  },
  "supabase/migrations/20261205130000_b135b_receipt_stamp.sql": {
    addOnly: false,
    reason: "B-135(b) PR 3 / MGT-83-AC6: CREATE OR REPLACE of app.b011_receipt_write only (same 16-arg signature, owner, ACL, search_path and lock settings). With org flag b135b_custodian_settings ON, a new receipt takes the setting writers' advisory locks and stamps the custodian resolved at that moment (property override, else the single primary owner's setting); none resolvable returns custodian_missing and writes nothing. Flag OFF stamps owner exactly as before; corrections keep their recorded stamp; the audit row adds depositCustodian. Not add-only: rewrites existing function behavior. No table, grant, flag, data or outbound change.",
  },
  "supabase/migrations/20261205120000_b135b_custodian_settings.sql": {
    addOnly: false,
    reason: "B-135(b) / MGT-83-AC5/AC6: new private append-only owner and property deposit-custodian version tables, internal writers, a timestamp resolver (property override > is_primary owner setting > missing, never a fabricated owner) and one admin-only service command behind org flag b135b_custodian_settings (default OFF). No existing table, function or row changes; app.b011_receipt_write is untouched. Non-add-only only because of the new ACLs (service_role EXECUTE on the command, no table grants).",
  },
  "supabase/migrations/20261203130000_b118_auto_slot_agreement.sql": {
    addOnly: false,
    reason: "B118 / approved Round 8 TEN-56-AC8 and VEN-27-AC5: new private immutable slot-agreement evidence and hash-pinned replacements of B095 proposal record, B088 single time-state rule and three already-authorized current visit readers (approved D4/D6 agreement basis and scoped vendor reason). No fabricated tenant accepted event, no backfill, no outbound delivery or flag activation. Existing phone/out-of-slot/change-request paths and share-link reads remain.",
  },
  "supabase/migrations/20261203120000_b136_independent_rent_channels.sql": {
    addOnly: false,
    reason: "B-136 G4: forward-only independent rent source admission, separate B028 Email and B037 LINE ownership and provider-start fences, status evidence, and no LINE-originated rent Email. Preserve B124 producer predicates, B120 non-rent/legacy policies and historical rows. New private event-ownership/admission tables and constrained nullable terminal Email owner; no flag activation. Non-add-only: function bodies, ACLs and constraint changes require full review, disposable validation and PE handoff.",
  },
  "supabase/migrations/20261203110000_1124b_324_cotenant_invite_gate.sql": {
    addOnly: false,
    reason: "1124b #324: existing resend claim eligibility narrows co-tenant invites to strict organization opt-in. Replaces one existing function; no ACL, flag activation, data backfill or outbound change. Application separately gated.",
  },
  "supabase/migrations/20261203100000_1124b_326_esign_read_scope.sql": {
    addOnly: false,
    reason: "1124b #326: forward-only metadata column privilege narrowing and existing signer-facts reader replacement; fail closed on unexpected table SELECT, preserve legacy column allowlists and existing private helper ACL. Privilege/behavior change, not add-only. No data backfill, flag or outbound change; application separately gated.",
  },
  "supabase/migrations/20261203090000_1124b_320_settlement_dual_authorize.sql": {
    addOnly: false,
    reason: "1124b #320, Ron 2026-12-02 Split by duty: CREATE OR REPLACE of seven existing settlement terms writers (app.b011_open, app.b011_edit_draft, app.b011_send 12-arg, app.b011_prepare_evidence_upload, app.b011_evidence_bytes, app.b011_attach_evidence, app.b011_change_evidence), each identical to its current body plus one b017_authorize leases.edit check after admission. Not add-only: rewrites existing function behavior (an accountant with pay.record only is now refused). Same signatures, owners, ACLs, search_path and lock settings; refund/top-up writers, readers, b011_admit and the empty-table abort unchanged; no table, grant, flag, data or outbound change.",
  },
  "supabase/migrations/20261202090000_b135_deposit_custodian.sql": {
    addOnly: false,
    reason: "B-135 option (c), hub #293: nullable CHECK-constrained deposit_custodian, no default or backfill. Redefines both active receipt insert functions (app.b011_receipt_write and app.b011_receipt_void) to stamp owner on new receipts and preserve previous custodian on revisions. Not add-only: a new CHECK and existing function behavior changes. Same signatures, owners, ACLs, append-only guard, flags and readers; no authorization or outbound change.",
  },
  "supabase/migrations/20261201090000_b041_sa2_5_lineage.sql": {
    addOnly: false,
    reason: "B-041 S-a2.5 / PLT-34, design r3 sections 3, 4 (MFA lineage) and 10 (MFA/session), the B-075 S2 gate: two new trigger functions with pinned search_path and no client EXECUTE, app.auth_challenge_lineage_guard (BEFORE INSERT OR UPDATE on public.auth_challenges: provenance immutable; a LINE challenge needs a verified flow and the active owner at its generation) and app.line_session_lineage_guard (BEFORE INSERT OR UPDATE on app.b033_line_sessions: a new or retargeted projection belongs to its identity's principal, never sits on a non-LINE context, and must carry the active owner lineage when the identity has an owner row, else P0033). CREATE OR REPLACE of app.b041_session_context_guard (a LINE context needs its LINE projection at the same lineage; a non-LINE context never sits on one) and app.b033_liff_remember (the projection upsert carries the flow's lineage). Not add-only: new triggers on existing tables and two redefined functions change writer validation. With no owner rows (owner adoption OFF everywhere) every existing LINE and Email result is unchanged; existing rows are not rewritten. No flag, grant, data or outbound change.",
  },
  "supabase/migrations/20261130140000_b041_sa2_4_session_context.sql": {
    addOnly: false,
    reason: "B-041 S-a2.4 / PLT-34, design r3 section 5 (shadow mode): two new read-only SECURITY DEFINER functions with pinned search_path, app.b041_account_grants (service_role EXECUTE only) and app.b041_session_context (authenticated and service_role EXECUTE; PUBLIC and anon revoked). Not add-only: new EXECUTE grants. No existing function, trigger, policy, table, grant, flag, row or outbound change; nothing existing calls either function. Matching Worker writes app.session_contexts at session mint and projects app.session_id/app.context_revision transaction-locally; no authorization result changes.",
  },
  "supabase/migrations/20261130130000_mgt169_rejection_row.sql": {
    addOnly: false,
    reason: "MGT-169-AC3 (Codex r3 / Ron PR-103): one nullable payments.rejected_row_invoice_id with a same-organization, same-lease FK to invoices (anchored on a new trivially unique invoices (org_id, lease_id, id) key), a CHECK that only a rejected payment carries it, and a partial index. Conservatively not add-only under the manifest constraint rule; every existing row is NULL. Written only by the 3.0 quiet rejection in the same UPDATE; no trigger, function, grant, policy, flag, backfill or outbound change.",
  },
  "supabase/migrations/20261130120000_b062_owner_home_v1_flag.sql": {
    addOnly: false,
    reason: "B-062 O-HOME summary row / O-OVW 總覽 (OWN-27), PENDING-RON PR-008 option a: one disabled flag row (owner_home_v1, enabled false, empty allowlist, ON CONFLICT DO NOTHING). Not add-only: a flag-row insert. No table, function, grant, existing-row, data or outbound change; the Worker reads it fail-closed, so either order of apply is safe.",
  },
  "supabase/migrations/20261130110000_b041_sa2_3_line_writer_locks.sql": {
    addOnly: false,
    reason: "B-041 S-a2.3 / PLT-34, design r3 sections 3 and 8.2: replaces the latest bodies of app.b033_link, app.b101_match, app.b101_review and app.b033_liff_remember so they take the one canonical app.lock_line_owner provider/hash lock (retiring the seed 33 channel+hash and seed 101 hash keys) and, only when an owner row exists, the owner gate; adds app.line_owner_gate and a BEFORE INSERT OR UPDATE owner guard on public.line_account_links. Not add-only: rewrites existing function behavior and adds a trigger on an existing table. Same signatures and grants; no flag, data or outbound change; with no owner rows every result is unchanged. Matching Worker (vendor-scope/vendor-job-routes lock) required.",
  },
  "supabase/migrations/20261130100000_b041_sa2_2_primitives.sql": {
    addOnly: false,
    reason: "B-041 S-a2.2 / PLT-34, design r3 sections 3, 5, 8.2 and 9: inert primitives. Adds app.lock_line_owner (seed 41 canonical provider/hash advisory lock) and its key function app.line_owner_lock_key and app.require_active_line_owner (defined, not called), service_role-only EXECUTE grants, BEFORE INSERT OR UPDATE write guards on the empty app.staff_line_bindings and app.session_contexts (UPDATE path NOWAIT only: the row is held first), and two disabled flag rows (multi_login_context, multi_login_methods). Not add-only: new grants and flag-row inserts, and the guards add constraints on writes. No caller, existing-function, existing-row or outbound change.",
  },
  "supabase/migrations/20261130090000_b041_sa2_member_status_cleanup.sql": {
    addOnly: false,
    reason: "B-041 S-a2.1 / PLT-34 MGT-154-AC5, design r3 section 8.2 (r3.1): new BEFORE UPDATE OF status trigger on public.org_members that changes existing writer locking (principal lock with bounded lock_timeout on a real transition into suspended/removed; deletes that org's staff binding, consumes its staff flows, revokes only its staff-context sessions), plus two service-only definer functions. No flag, data or outbound change; broad session revokes kept until S-a2.9.",
  },
  "supabase/migrations/20261129090000_b071_s2_notice_read.sql": { addOnly: false, reason: "MGT-130 hub #232 (B-071 S2 withdrawn notice card): replaces the latest app.b071_read_renewal body with one added staff-only key, noticeVersion (the notice head's current version incl. a withdrawn notice's planned date). Same signature, admission and grants; tenant app.b089_read unchanged. No table, flag, write or outbound change. Apply after 20261128110000 with the matching Worker." },
  "supabase/migrations/20261128110000_b071_renewal_s1.sql": { addOnly: false, reason: "MGT-130 AC1-9 / TEN-57 AC6-8, design r2 + #221: shared party keys, staff-first intent, private renewal terms/receipts and same-transaction createLease producer with deferred integrity. Replaces latest B089/R34 bodies and constraints. Matching Worker required; no flags or outbound changes." },
  "supabase/migrations/20261128120000_line_one_liff.sql": {
    addOnly: false,
    reason: "PLT-34-AC4 / one-LIFF design r1: shared LIFF ID, private RLS last-used preference and service-only gateways; replaces latest configuration guard and LINE ID projections only. Legacy IDs retained. No flag writes, backfill, outbound or deployment. Apply after B-071 20261128110000; matching Worker and SDK acceptance required before rollout.",
  },
  "supabase/migrations/20261128100000_b011_lpq75_reattach.sql": {
    addOnly: false,
    reason: "LPQ-75 / MGT-168-AC3: replaces the latest attach and picker bodies so a detached handover photo can be selected after reload and restored on the same line with stable evidence/asset identity, cap, revision, audit and request replay. Not add-only: changes existing function behavior. Same signatures and grants; no new function, CHECK op, data backfill, flag or outbound change.",
  },
  "supabase/migrations/20261127190000_mgt131_handover_schedule.sql": {
    addOnly: false,
    reason: "MGT-131-AC9 / TEN-57-AC8: private immutable schedules and receipts, exact transactional B-089 facts, authenticated reader and service-only writer. New constraints and EXECUTE grants; no sends or UI. handover_schedule OFF; renewal_drafted still missing.",
  },
  "supabase/migrations/20261127130000_b089_tenant_intent.sql": {
    addOnly: false,
    reason: "TEN-57 AC1-8 design r3.1: private RLS intent/notice versions, receipts, audit and staff-action facts; constrained heads, service-only gateways and disabled flag. No actual move-out write-through. Requires matching today reader; activation blocked pending producers.",
  },
  "supabase/migrations/20261127210000_b011_stale_editor.sql": {
    addOnly: false,
    reason: "MGT-168-AC4 slice 1b prerequisite: service-only stale-editor reader with pinned search_path and repeated admission. New EXECUTE privilege; no writes or flag change.",
  },
  "supabase/migrations/20261127220000_b011_r3mo_cancel_and_refund_proof.sql": {
    addOnly: false,
    reason: "MGT-168-AC5/AC6: cancellation with retained revision/audit history and draft-only evidence release; private RLS refund proofs, service-only prepare/seal/read/atomic attachment. Replaces guards and edit/refund gateways, widens operation CHECKs. Flags unchanged; no storage I/O in SQL. Old no-proof refund signature remains compatible.",
  },
  "supabase/migrations/20261127090000_b041_sa1_foundation.sql": {
    addOnly: false,
    reason: "B-041 S-a1 / PLT-34, PR-100 a/a, design r3 section 8.1: inert foundation with four empty private RLS tables, nullable columns, CHECKs, FKs and indexes. Conservatively not add-only under the manifest constraint/REVOKE rule. No functions, triggers, inserts, grants, flag rows or caller changes; all FK/ALTER locks share bounded timeouts (r3.1).",
  },
  "supabase/migrations/20261127200000_b011_receipt_record_stale.sql": { addOnly: false, reason: "MGT-110-AC11: service-only receipt writer overload checks displayed source under lease lock; old signature fails closed. Coordinated Worker required; no flag, backfill or outbound changes." },
  "supabase/migrations/20261127100000_b011_mgt110_receipts.sql": { addOnly: false, reason: "PR-097(a) MGT-110: private append-only receipt history, proof intents and source provenance; replaces settlement gateways and operation constraints, retires arbitrary deposit writes. New service-only grants. No backfill, flag or outbound changes; coordinated Worker required, migration apply separately gated." },
  "supabase/migrations/20261127180000_b005_s4a_signup.sql": {
    addOnly: false,
    reason: "B-005 S4a: OFF acquisition flag, admission invariants and owner-only enablement; replaces B-056 membership predicate and restricts admission writes. No backfill, activation, outbound or revert. Matching Worker required before ON.",
  },
  "supabase/migrations/20261126150000_b011_s1c_lpq69.sql": {
    addOnly: false,
    reason: "LPQ-69 B-011 S1c: forward-only gateway replacement for short upload authorization/seal transactions, evidence-read lock timeout, read-only latest-version picker and portal provenance redaction. Adds a private pure JSON projection helper; existing gateway signatures and ACLs retained. No table rewrite, data backfill, flag or outbound change. Requires the matching adapter for storage outside transactions; deposit_settlement remains OFF.",
  },
  "supabase/migrations/20261126130000_b086_payment_report_screenshots.sql": {
    addOnly: false,
    reason: "B-086 TEN-53/MGT-156 backend: private screenshot bucket, RLS intents/assets/links and immutable guards; service-only verification, atomic submit/edit, authorization and tombstone cleanup. Replaces tombstone CHECKs and extends B-117 via a compatible wrapper. No flags enabled, UI, outbound or backfill. Migration application remains separately gated.",
  },
  "supabase/migrations/20261126160000_b129_email_copy_context.sql": {
    addOnly: false,
    reason: "PLT-57 R26: three service-only read gateways for invitation/handoff copy and actual fallback Email queue evidence; private tables remain private. New EXECUTE grants; no flag, producer, expiry or delivery mutation.",
  },
  "supabase/migrations/20261125120000_b011_s1c_settlement_evidence.sql": {
    addOnly: false,
    reason: "B-011 S1c DESIGN-r2: verified server-received uploads and move-out handover bindings. Fences and requires legacy evidence empty, preserves populated money tables. Adds private RLS assets/intents, line/version/source constraints and immutable guards; replaces evidence source and ledger operation CHECKs, line snapshot/correction/reader functions; extends demo tombstone path CHECK. Service-only gateways, no flag or outbound change. Old Worker remains compatible while deposit_settlement is OFF. PR-091 a-prime pending policy decision.",
  },
  "supabase/migrations/20261124180000_b128_repair_category.sql": {
    addOnly: false,
    reason: "B-128 TEN-56-AC11: nullable repair_category with a new six-value CHECK; conservatively not add-only under the constraint rule. No backfill, grants, SQL functions or legacy category changes.",
  },
  "supabase/migrations/20261124160000_b120_handoff_notifications.sql": {
    addOnly: false,
    reason: "B-120 PLT-55 binding review amendments: private RLS occurrence/recipient/owner/preferences and admission epochs, source savepoint triggers, effective-brand legacy LINE suppression and matching B-028 Email ownership, single-attempt B-028 fence, shared B-033 fallback/expiry. Not add-only: replaces latest delivery/legacy enable functions, extends B-028 center source/kind constraints and preserves legacy job uniqueness with a partial index excluding B-120 event-keyed bells; preflights all 12 replaced bodies and all three changed constraints; replaces center validators and B-064 readers for bell-only availability independent of outbound. Defaults OFF. No migration application or outbound authorization implied.",
  },
  "supabase/migrations/20261124190000_b001_s3a_line.sql": {
    addOnly: false,
    reason: "B001 S3a-line AUTH-1..7: protected single-use LINE evidence, NOLOGIN writer, invoker plain-DML fence including runtime superuser, exact legacy column grants, signer/version guards and retention purge. md5 preflights; default-OFF gates. Runtime server code remains trusted (integrator S-A); no login role/bootstrap change or provider/outbound activation.",
  },
  "supabase/migrations/20261124170000_b001_s3a_mail_copy.sql": {
    addOnly: false,
    reason: "B001-S3a-mail Round 24: signing invitation binding/expiry triggers and backfill; refuses rotation during open signing, preserves invitations reused by open versions; three pinned-search-path functions with restricted grants; md5-preflighted replacement of b028_delivery_claim adds generic signing-email suppression. No flag activation. Apply after 20261124150000.",
  },
  "supabase/migrations/20261124150000_b001_s3_bell_2.sql": {
    addOnly: false,
    reason: "B001-S3-bell-2 (TEN-60-AC7, Round 22 Q4 / MGT-158-AC20). Not add-only: extends both notice and center kind CHECKs, replaces the md5-preflighted recipient validator and session reader to admit the document-checked tenant/owner row. Adds one service_role-only SECURITY DEFINER writer with pinned search_path, private source facts and signer/version idempotency. Existing B064 dest_ref remains the version id. No backfill, flag or outbound change; legacy versions emit no row. Integrator orders after 20261124140000_b001_s3b_void.sql (PR #333).",
  },
  "supabase/migrations/20261124140000_b001_s3b_void.sql": {
    addOnly: false,
    reason: "B001-S3b-void, MGT-158-AC25/TEN-60-AC9, PR-080 V1–V5: replaces six pinned bodies; replaces the asserted one-record UNIQUE with one-live-record partial UNIQUE; adds immutable void metadata and private signature snapshots. Admin-only void and admin/manager history gateways, service-only EXECUTE, RLS+FORCE/no table grants. Retains files, signed_at, ACTIVE tenancy, all finance and stored_bytes. No cap reader/new lease column, flag change or outbound. Record replay labels historical voided records; portal readers exclude them.",
  },
  "supabase/migrations/20261124130000_b001_s3a_30day.sql": {
    addOnly: false,
    reason: "B001-S3a-30d (MGT-158-AC22/AC24; Ron PR-078 / Round 22). Not add-only: a new BEFORE INSERT OR UPDATE trigger refuses a v3 version entering sent with sign_by beyond the end of send date + 30 in organizations.timezone. New SECURITY DEFINER function, pinned search_path, no application EXECUTE. No existing function replacement, backfill, flag or outbound change; legacy versions unaffected.",
  },
  "supabase/migrations/20261124120000_b001_s3b_paper.sql": {
    addOnly: false,
    reason: "B-001 slice B001-S3b (Ron PR-068, PR-075; Round 14 F4-F6, Round 15 OQ-7/8/11/12; design notes r1-r3, Codex design r3 PASS). Not add-only: it adds a BEFORE INSERT trigger to public.lease_signed_pdfs (refuses every legacy row on an org with both brand flags; S3-R12) and to public.esign_versions (paper is final). Adds three private tables in app (lease_paper_staged_files, lease_paper_contracts, lease_paper_contract_files; RLS+FORCE, no grants, owner-only write guard, record tables never updated or deleted), service_role-only gateways (stage, unstage, record, view, file) and the OFF-by-default stage sweep. No public.files row; no function body replaced; 0 rows changed; nothing writes a delivery or notification table.",
  },
  "supabase/migrations/20261124110000_b001_s3a_esign.sql": {
    addOnly: false,
    reason: "B-001 slice B001-S3a, the 3.0 e-sign back end (Ron PR-075; design notes r1 + r2, Codex design r1 FAIL / r2 PASS). Not add-only: it replaces the esign_signers party_role CHECK (adds company), drops NOT NULL on esign_signers.email (3.0 LINE-linked signers only, enforced by a new trigger), CREATE OR REPLACEs esign_version_guard and esign_child_guard (one marked edit each, md5 of the live bodies asserted first) and the RLS helpers app.esign_can_read / esign_can_read_version / esign_audit_summary (self-signer branch limited to tenant and owner rows), adds new BEFORE triggers that refuse writes (one open signing per lease for every version, 3.0 composition, expiry, eligibility) and new column grants. New columns are nullable or have a stored default (no rewrite). No flag, row or outbound change.",
  },
  "supabase/migrations/20261124100000_b001_s3_bell.sql": {
    addOnly: false,
    reason: "B-001 slice B001-S3-bell (Codex r4 S3-R16; Ron PR-075; Round 15 OQ-7, Round 18 Q1; design note r1). Not add-only: it replaces the kind CHECK and b017_center_exact_source on app.b028_center_events (NOT VALID then VALIDATE; exact current definitions asserted first) and CREATE OR REPLACEs four center functions from their md5-asserted live bodies (b028_center_source_valid, b028_center_recipient_valid, b028_center_session, b064_center_session), adding e-sign branches only. Adds the private immutable table app.b001s3_esign_notices (RLS, no grants, UNIQUE(org_id,id), owner-only INSERT guard), app.b028_center_events.esign_notice_id with FK and UNIQUE, and two service_role writers that write nothing unless org esign_bell is on. 0 rows changed; nothing writes a delivery or notification-event table.",
  },
  "supabase/migrations/20261124090000_b005_s2_cotenant_invites.sql": {
    addOnly: false,
    reason: "B-005 S2 co-tenant portal invites (design note s2-design-note-r2.md §3.2; Ron PR-075, Codex S3-R20; MGT-158-AC18). Not add-only: CREATE OR REPLACE of app.b005_resend_claim with its complete 20261106090000 declaration and body, changing one predicate so a tenant invitation is eligible for a lease party of role primary or co_tenant (contact not archived, as before; occupant and guarantor stay ineligible); SECURITY DEFINER, pinned search_path, replay behaviour and the REVOKE/GRANT (authenticated) are restated unchanged. Adds app.b005_resend_used(uuid,uuid), SQL STABLE SECURITY DEFINER with a pinned search_path, EXECUTE revoked from PUBLIC/anon/authenticated/service_role and granted to authenticated: true only when the caller is admin/manager of the org, the active-org pin matches, INVITE_RESEND_RESULTS is enabled and a non-rejected resend request exists for the invitation; false otherwise; no row data. No table, flag, seed or data change; INVITE_RESEND_RESULTS stays OFF; 0 outbound. Old Worker compatible: it never calls the new reader and the claim keeps its signature. Sorts after 20261123170000.",
  },
  "supabase/migrations/20261123180000_b011_s1b_refund_topup.sql": {
    addOnly: false,
    reason: "B-011 S1b refund and top-up gateways (design note r3 + r4-s1b; B011-R12/R13 and the R14 TS fix folded in per Ron PR-076). Not add-only: on the empty deposit_settlement_payments table (fenced with LOCK TABLE ACCESS EXCLUSIVE, asserted empty) it adds NOT NULL paid_on/version_no/minor_unit and refund-only, cap, method and no-account-data CHECKs; adds the S1a write guard (append-only) to deposit_settlement_topups; adds the private helper app.b011_money and three service_role-only SECURITY DEFINER gateways (b011_record_refund, b011_record_topup, b011_topup_view); CREATE OR REPLACE of app.b011_view with only the refund date field changed (paid_on); REVOKEs service_role EXECUTE on app.mf3_topup_record / app.mf3_topup_view (bodies unchanged). deposit_settlement stays OFF; no flag, seed, ledger, owner-report, notification or outbox change. Old Worker: the shipped MO-TOPUP server module called the mf3 gateways, so an old Worker's top-up page reads as unavailable and its 記錄已收 fails closed until the new Worker is deployed (the flag is OFF everywhere).",
  },
  "supabase/migrations/20261123170000_b001_s3_brand_flags.sql": {
    addOnly: false,
    reason: "B-001 slice B001-S3-flags (Codex r4 S3-R12; Ron PR-073 a, PR-075; design note r1). Not add-only: a row backfill and a new CHECK on public.organizations. Under an ACCESS EXCLUSIVE lock it sets feature_flags brand_v2 = true on every organization whose brand_v3 is JSON true and whose brand_v2 is not (expected: 2 internal staging orgs, 0 on prod; the NOTICE prints the count), then adds VALID CHECK organizations_brand_v3_needs_v2 (NULL-safe: brand_v3 IS DISTINCT FROM true OR brand_v2 IS NOT DISTINCT FROM true; a missing key, JSON null or non-boolean is not true). Adds app.org_brand_v3_effective(uuid) (SQL STABLE SECURITY DEFINER, pinned search_path, EXECUTE service_role only). Both deployed Workers set BRAND_V2=true, so the app's effective 3.0 is unchanged for every row. No flag turned on, no grant change elsewhere, 0 outbound. Sorts after 20261123130000.",
  },
  "supabase/migrations/20261123160000_b011_s1a_deposit_settlement.sql": {
    addOnly: false,
    reason: "B-011 S1a deposit-settlement writers (design note r3; Codex design r3: R01/R08/R09 resolved, QA #3/#7 closed by design; Ron G7, PR-071, PR-072 a). Not add-only: on the empty deposit_settlement_* tables (fenced with LOCK TABLE ACCESS EXCLUSIVE, then asserted empty) it drops UNIQUE(org_id,lease_id,basis) for a partial unique index of one live settlement per lease, drops UNIQUE(settlement_id,seq) for UNIQUE(settlement_id,version_no,seq), adds version/draft columns, CHECKs and a copied-from FK, replaces the revisions operation CHECK, adds app.deposit_settlement_versions and app.b011_requests (RLS on, no grants), REVOKEs every application privilege (service_role included) on the settlement tables, adds the app.b011_write_guard trigger (owner-of-gateway check plus immutability invariants) and four service_role-only SECURITY DEFINER gateways (b011_open, b011_edit_draft, b011_send, b011_view) with private helpers. deposit_settlement stays OFF; no flag, seed, ledger, owner-report, notification or outbox change. Old Worker compatible: nothing on main writes these tables; the MF-3 readers/writer keep working on the same header columns.",
  },
  "supabase/migrations/20261123130000_b001_s1_void_actor.sql": {
    addOnly: false,
    reason: "B-001 slice B001-S1 (B-001 Class B triage item 11, CAP-P-10; design note r1, Codex r1 PASS). Not add-only: CREATE OR REPLACE of public.esign_version_guard() from its current 20261114000000 (B-056) body byte for byte plus one marked B001-S1 block after the existing active-unpaused-admin check: a void (NEW.status = 'voided') also needs auth.uid() not NULL and equal to NEW.voided_by, NEW.state->>'voided_by' equal to NEW.voided_by, and a live public.auth_sessions row for NEW.voided_by, else 42501 'Void actor must be the session user'. Stricter only. Same signature, owner, LANGUAGE, SECURITY DEFINER, search_path and ACL (CREATE OR REPLACE keeps them; no REVOKE/GRANT issued); src/server/esign/esign-void-actor.integration.test.ts strips the block and compares the rest with the B-056 source, and pins the ACL. No table, column, policy, grant, flag, seed or data change. No outbound.",
  },
  "supabase/migrations/20261123120000_b095_ven_visit.sql": {
    addOnly: false,
    reason: "B-095 VEN-VISIT S1, back end only (VEN-27-AC1…AC4/AC6 data, MGT-146-AC1/AC2/AC4, TEN-56-AC3 vendor half; design note r2 + r3, Codex r3 PASS; Ron PR-065 a). Not add-only: three CREATE OR REPLACEs, each its only definition byte for byte plus one marked addition (src/server/b095-vendor-visit.test.ts strips each and compares the rest with the source lines): app.b088_time_state (20261121150000:170-197; + one statement: a phone agreement on the current proposal reads as agreed until the tenant's own 換個時間), app.b013_record_vendor_appointment (20261105190000:71-128) and app.b013_record_appointment (20261107120000:281-330) (+ one ELSIF each: no legacy vendor_proposed while vendor_job_v3 AND tenant_visit are ON, decided after the ticket lock under SHARE locks on the switch rows and the organization; answers rejected_disabled). Same signatures, owners, SECURITY DEFINER, search_path; ACLs restated; the 20261107151000 ALTER FUNCTION ... SET lock_timeout = '3s' lines are restated verbatim because CREATE OR REPLACE resets settings. NEW: app.b095_requests (ledger) and app.b095_time_agreements (phone agreements), RLS on, every privilege revoked from PUBLIC/anon/authenticated/service_role, immutable rows (app.b013_approval_immutable_row), NOT NULL / CHECK / FK constraints; five service-only VOLATILE SECURITY DEFINER gateways with search_path pg_catalog, pg_temp (app.b095_vendor_propose, app.b095_vendor_record_phone, app.b095_staff_record_phone with lock_timeout=3s; readers app.b095_vendor_visit, app.b095_staff_visit) and five internal helpers with no role EXECUTE (b095_enabled, b095_blocker, b095_legacy_proposal_closed, b095_record, b095_vendor_write). Writers insert B-013 vendor_proposed rows (proposed_end NULL) and one audit_log row per staff phone record. Behind the existing vendor_job_v3 AND tenant_visit gates; no new flag; no policy, existing grant, seed, flag value or data change; maintenance_tickets only row-locked; 0 outbound.",
  },
  "supabase/migrations/20261122100000_b076_record_history.sql": {
    addOnly: false,
    reason: "B-076 S3 (BR3-DEP 看紀錄 reader; MGT-136-AC1, AC3, AC4, AC5; design note r2, Codex r2 PASS; Ron 2026-11-22 decision 2, hub DECISIONS a3872ee). Not add-only: CREATE OR REPLACE of the existing app.b076a_phone_history (same signature, owner, settings and ACL) adds the explicit session-user binding (actor = auth.uid()) and the B-056 pause predicate on the selected and live org, so a paused member or a session presented under another user is refused where it was admitted before. Adds ONE new VOLATILE service-only SECURITY DEFINER gateway app.b076_record_history (search_path=pg_catalog,pg_temp; EXECUTE to service_role only): env/live tuple, live session = auth.uid(), active unpaused membership, public.b017_resolve keys (stmt.view for payment history: admin, manager, accountant; props.view for lease history: admin, manager), brand_v3 + the default-OFF record_history flag (OFF returns NULL; no row seeded), the record in this org; named structured fields only, never snapshots; the accountant projection never selects the reason. No table, policy, grant, seed or data change. No outbound.",
  },
  "supabase/migrations/20261123100000_b124_s1_fail_closed_defaults.sql": {
    addOnly: false,
    reason: "B-124 S1 fix-forward (#300 follow-up; MGT-157-AC6, CAP-M-09). Staging already applied 20261121200000, so this is a new file. Re-pins app.b010_schedule_rent, app.b028_claim_scheduled and app.b037_event_reason from their S1 post-images, now including pg_get_function_arguments and pg_get_expr(proargdefaults, 0) so a drifted default aborts the rewrite (fail-closed). Replaces the e.local_date form of the move-out predicate in b028_claim_scheduled and b037_event_reason with the approved caller-date form already used by b010_schedule_rent (later of p_instant and clock_timestamp() as the org-local date). AC6 unchanged: automatic reminders still stop after move-out; app.b010_manual_reminder is not rewritten; no invoice write. Not add-only: it rewrites two existing function bodies. No table, column, grant, flag, data or outbound change.",
  },
  "supabase/migrations/20261123100001_b124_s2_stop_guard_tx.sql": {
    addOnly: false,
    reason: "B-124 S2 fix-forward (#301 follow-up; MGT-157-AC6, CAP-M-09). Staging already applied 20261121210000, so this is a new file. CREATE OR REPLACE of app.b124_invoice_stop_guard: leaving void/written_off is still rejected for every role (23514); entering them is allowed only when a matching app.b124_invoice_stops row for this invoice, org, kind and txid_current() exists in the same transaction (the writer inserts that row immediately before the UPDATE). Removes the blanket current_user exemption. Same trigger, owner, grants, search_path and error codes. AC6 unchanged and tightened for (3): unpaid invoices stay payable and cannot be auto-voided; ordinary open/partially_paid/paid writes still succeed. Not add-only: it rewrites an existing trigger function. No table, column, policy, flag, data or outbound change.",
  },
  "supabase/migrations/20261121210000_b124_s2_bill_stop.sql": {
    addOnly: false,
    reason: "B-124 S2a (LPQ-50; MGT-157-AC4/AC7/AC8, Ron 2026-11-21 22:17 PST and 2026-11-22). Not add-only: a NEW BEFORE UPDATE OF status trigger on public.invoices (b124_invoice_stop_guard; unflagged) refuses any move into void/written_off except through the writer in the same transaction and any move out of them; no existing code writes either value, so no working path changes. CREATE OR REPLACE of app.b092_owner_units and app.b092_owner_unit by a counted patch (one predicate each: written_off joins draft/void as not part of the owner's month bill; same signature, owner, ACL, SECURITY DEFINER and proconfig, re-checked). NEW: platform_settings seed lease_end_invoices OFF (ON CONFLICT DO NOTHING); app.b124_stop_commands and app.b124_invoice_stops (RLS on, every privilege revoked from PUBLIC/anon/authenticated/service_role); service-only VOLATILE SECURITY DEFINER app.b124_stop_bill (the ticked bills of one lease x month, MGT-157-AC8 amended; lock_timeout 2s; request-key command row, b087 advisory key, lease SHARE, ticked invoices FOR UPDATE in id order; void only with no money against a bill; void_reason gets the fixed marker b124:stopped), app.b124_stop_history and app.b124_stop_receipt (the caller's own command receipt by request id, read-only); internal app.b124_flag_on (no grant); IMMUTABLE app.b124_lease_ended (EXECUTE to authenticated, service_role). No ledger posting, no data change, 0 outbound. B-124 S1 (20261121200000) must be renumbered after this file if it lands later.",
  },
  "supabase/migrations/20261121190000_b077_today_snooze.sql": {
    addOnly: false,
    reason: "B-077 (BR3-DEP) + MGT-142-AC1…AC9 今天「稍後再說」 (design note r3.1, Codex r4 PASS). Not add-only by the table rule (two new tables with NOT NULL columns and CHECK/FK constraints), though old code never touches them: app.b077_today_snoozes (per viewer, key allowlist that can never hold payment:/reply/overdue:) and the append-only app.b077_owner_link_events, both RLS on with no application grants. Adds ONE AFTER row trigger on the existing public.property_owners (insert, delete, and updates of org_id/property_id/owner_contact_id/effective dates) whose SECURITY DEFINER function only INSERTs an event row (no UPDATE, no unique key besides a fresh identity id, no FK), so it changes no property_owners row and adds no lock another writer can wait on. Internal helpers app.b077_actor and app.b077_source_token are granted to no one; three VOLATILE service-only SECURITY DEFINER gateways app.b077_snooze_list/_save/_clear (search_path=pg_catalog,pg_temp; EXECUTE to service_role only; env/live tuple, app.b013_actor, public.b017_resolve native admin/manager/accountant with dash.view, not paused). No existing function, policy, grant, flag or data change; nothing outbound.",
  },
  "supabase/migrations/20261118120000_b123_plan_tier_standard.sql": {
    addOnly: true,
    reason: "B-123 / C-plan-2 (Ron 2026-11-18 20:37 PST). Appends 'standard' to public.plan_tier. No table, column default, existing row, policy, grant, function or flag change. No outbound. ADR-112 (new-table default privileges) is not applicable because no table is created.",
  },
  "supabase/migrations/20261118100000_b059_maint_unit_assign.sql": {
    addOnly: false,
    reason: "B-059 / DO-3 (MGT-118-AC1…AC8; GS-24, GS-46; Round 7 frames 設定・單位分派 and 負責的單位・{名字}). Tier 2. Not add-only: two NEW RESTRICTIVE policies on existing tables (b059_maint_unit_scope on public.maintenance_tickets, b059_maint_unit_photo_scope on public.ticket_attachments) that narrow ticket visibility for active maintenance members of an organization with maint_unit_assign ON; while the flag is OFF (seeded OFF) every row passes and every existing query keeps its text and result. Also NEW: app.b059_unit_assignments and app.b059_assign_commands (RLS on, no application grants; FKs to org_members, invitations and units with ON DELETE CASCADE), the platform_settings seed maint_unit_assign OFF (ON CONFLICT DO NOTHING), service-only VOLATILE definers app.b059_assign_view / app.b059_assign_save (EXECUTE service_role only; request-id idempotency, row locks, audit_log row), the internal app.b059_flag_on (no grant) and four STABLE definer RLS helpers granted to authenticated (b017_denied_orgs pattern, the caller's own rows only): three argument-less ones the ticket policy reads once per statement as InitPlans, and app.b059_ticket_visible(uuid), a self-validating per-row check for the photo policy made of caller-first primary-key / composite-index probes (true only for an active, unpaused maintenance member of the ticket's org with the flag ON; no sublink there: 42P17). Also a new partial index b059_invitations_accepted_by_idx on public.invitations. No existing column, grant, policy, function or data change.",
  },
  "supabase/migrations/20261118110000_b065_stamp.sql": {
    addOnly: false,
    reason: "B-065 phase B slice P1 (VEN-18-AC6, AC9, AC10 data layer; design note hub 20-build/specs/B-065-phase-b-design.md): the direction-1 receipt stamp versions and consent-before-first-receipt. Not add-only by the table rule (three new tables with NOT NULL columns and CHECK/FK constraints), though old code never touches them: app.b065_stamp_versions (immutable canonical SVG art + sha256 + printed inputs and digest, contiguous per org and vendor contact), app.b065_stamp_consents (one per version, composite FK pins the contact, latest version only) and the request ledger app.b065_stamp_requests (actor/via/grant, contact, op, full-payload sha256 incl. the server-recomputed art digest, first answer); all RLS on with every privilege revoked from PUBLIC/anon/authenticated/service_role, immutable via app.b025_history_immutable, insert guards for version contiguity and same-org/contact/profile/grant scope. Migration-owned VOLATILE SECURITY DEFINER functions with search_path pg_catalog, pg_temp: eight service-only gateways (b065_stamp_view, b065_stamp_preview_by_grant, b065_receipt_stamp, b065_receipt_stamp_by_grant, b065_save_stamp, b065_save_stamp_by_grant, b065_consent_stamp, b065_consent_stamp_by_grant; writers also lock_timeout=3s) and internal helpers with no role EXECUTE (one input algorithm b065_stamp_inputs/b065_inputs_sha256, b065_inputs_fit, b065_art_meta_ok, b065_grant_enabled, b065_stamp_account, b065_stamp_grant, b065_stamp_locks, b065_stamp_state, b065_stamp_write, two insert-guard triggers, and the IMMUTABLE art check b065_svg_canonical). Admission is the B-026 account session or the B-025 document token hash, exempt_business only, behind vendor_activation (seeded OFF in phase A); every stamp mutation takes the request key, the exclusive per-org stamp mutex and phase A's issuer key shared, then share-locks every row it decides on before admission. No change to existing tables or functions; 0 outbound.",
  },
  "supabase/migrations/20261117120000_b092_owner_unit.sql": {
    addOnly: true,
    reason: "B-092 RO-UNIT (OWN-33-AC2/AC4; frame 總覽・我的物件・信義路 2 樓; PR-023). One new service-only read gateway app.b092_owner_unit for one authorised space (B-093 admission: env/live tuple, app.b013_actor, PR-015 org-local current-owner predicate; an unauthorised unit or room is errors.forbidden 42501). No table, policy, grant on existing objects, flag or data change.",
  },
  "supabase/migrations/20261117110000_b092_owner_units.sql": {
    addOnly: true,
    reason: "B-092 OWN-UNITS (OWN-33-AC1/AC4, RO-UNITS; Ron's owner round 2026-11-15; PR-014 closed into this item; OQ-095). One new service-only read gateway app.b092_owner_units (B-093 admission: env/live tuple, app.b013_actor, PR-015 org-local current-owner predicate per property). No table, policy, grant on existing objects, flag or data change.",
  },
  "supabase/migrations/20261117100000_b102_room_invites.sql": {
    addOnly: false,
    reason: "B-102 INV-ROOM (MGT-147, Ron 2026-11-15 14:38 PT; FE-ROOMINV strings P52 2026-11-16; design OQ-094). Not add-only: nullable room_id columns with two composite FKs each on app.unit_invite_secrets and app.unit_bindings, the one-live-secret index split into per-unit (room_id IS NULL) and per-room partial unique indexes, and CREATE OR REPLACE of unit_line_issue/rotate/accept/include_on_lease and the seat-cap trigger function (same signatures and ACLs). Every existing row has room_id NULL, so each legacy path behaves exactly as before while no room secret exists. New service-only app.unit_line_issue_room. brand_v3 + unit_line_invite gate the TS side; the gateway re-checks unit_line_invite.",
  },
  "supabase/migrations/20261116250000_b097_vendor_close.sql": {
    addOnly: false,
    reason: "B-097 VEN-CLOSE (VEN-29-AC1…AC4, MGT-146-AC3/AC4; RV-DONE; LPQ-25 item 3) and B-098 VEN-PHONE (VEN-27-AC3). Not add-only by the table rule (two new tables with NOT NULL columns and CHECK/FK/unique constraints), though old code never touches them: app.b097_completions (one row per vendor close; a partial unique index keeps one live close per repair) and the idempotency ledger app.b097_requests, both RLS on with all privileges revoked from PUBLIC/anon/authenticated/service_role. One new AFTER UPDATE OF status, closed_at trigger on maintenance_tickets (app.b097_supersede_completion) that only writes app.b097_completions, marking a vendor completion superseded when the ticket leaves that close; and two internal helpers with no role EXECUTE (that trigger function and app.b097_reopen_open). Four migration-owned VOLATILE SECURITY DEFINER gateways with search_path pg_catalog, pg_temp and EXECUTE to service_role only: app.b097_vendor_done_view, app.b097_vendor_complete (the assigned vendor's B-105 case bearer closes the repair with at least one explicit 處理後 photo), app.b097_staff_reopen (admin/manager within 168 hours, with a reason) and app.b098_vendor_tenant_phone (the reporting tenant's phone, assigned vendor on an open accepted case only). Writers lock every target including FK targets before the final admission decision and reserve every accepted request id. Behind the existing vendor_job_v3 gate (app.b105_enabled); no new flag; no change to existing tables or functions; 0 outbound.",
  },
  "supabase/migrations/20261116230000_b109b_shared_meter_bills.sql": {
    addOnly: false,
    reason: "B-109b (PR-036 = a, Ron 2026-11-16 「Agree on rec」; GS-53 = A). Not add-only: it replaces the existing app.b109_shared_meter_split body in place (same signature and ACL) so its shares come from the new pure app.b109_split_shares (exact div(), remainder to the first) and 依分表度數 prefers a utility run's typed reading. Adds app.b109_split_shares (IMMUTABLE, pure) and app.b109b_run_config (VOLATILE; every row lock first, then full admission; native admin/manager; shared_meter flag), both service-only SECURITY DEFINER with search_path=pg_catalog,pg_temp and EXECUTE to service_role only. No table, grant, policy, flag or data change. Posting applies the split only for one by-room unit with the flag ON; OFF is unchanged.",
  },
  "supabase/migrations/20261116240000_b091_owner_rules.sql": {
    addOnly: false,
    reason: "B-091 OWN-RULE (OWN-34-AC3/AC4, OWN-36; Ron's owner round 2026-11-15). Not add-only by the table rule (two new tables with NOT NULL columns and CHECK/UNIQUE/FK constraints; seeds the new owner_rules platform setting OFF with ON CONFLICT DO NOTHING), though old code never touches them: app.b091_owner_rule_revisions (append-only renewal-rule revisions = the activity log) and app.b091_owner_rule_commands (every request id reserved with its outcome), RLS on, no application grants; three migration-owned VOLATILE service-only SECURITY DEFINER gateways (search_path=pg_catalog,pg_temp; EXECUTE to service_role only): app.b091_owner_rule_set (request id, then every row lock, then full admission; PR-015 current owner; owner_rules flag; audit_log row), app.b091_owner_rule_view and app.b091_staff_rule_changes. No outbound.",
  },
  "supabase/migrations/20261116220000_b065_vendor_activation.sql": {
    addOnly: false,
    reason: "B-065 VF-1 phase A (VEN-17-AC1, AC5…AC7; GS-31): a signed-in vendor self-declares their issuer type. Not add-only by the table rule (a new table with NOT NULL columns and CHECK/FK constraints; seeds the new vendor_activation platform setting OFF with ON CONFLICT DO NOTHING), though old code never touches it: app.b065_issuer_types (append-only per org and vendor contact) and the idempotency ledger app.b065_issuer_requests (one row per accepted request id with caller, payload and first answer), both RLS on with all privileges revoked from PUBLIC/anon/authenticated/service_role, and migration-owned VOLATILE SECURITY DEFINER functions with search_path pg_catalog, pg_temp: service-only gateways app.b065_issuer_view and app.b065_save_issuer_type (EXECUTE to service_role only) and internal helpers app.b065_enabled and app.b065_account_contact (no role EXECUTE). Admission is the B-026 account session plus the caller's own vendor account (org staff refused), decided only after every row it reads or the inserts' FKs need is share-locked; audit_log row per change; idempotent per request id; no change to existing tables or functions; 0 outbound.",
  },
  "supabase/migrations/20261116190000_b112_vendor_address.sql": {
    addOnly: true,
    reason: "B-112 VEN-ADDR (Round 7 batch 4 ven-addr-confirm; VEN-18-AC5/AC6): a signed-in vendor saves their own confirmed address. Adds one private idempotency ledger app.b112_address_saves (RLS on, all privileges revoked from PUBLIC/anon/authenticated/service_role) and migration-owned SECURITY DEFINER functions with search_path pg_catalog, pg_temp: service-only gateways app.b112_vendor_address (read) and app.b112_save_vendor_address (write), plus internal helpers app.b112_enabled and app.b112_account_profile with no EXECUTE for any API role. Admission is the B-026 account session (app.b026_account_actor) plus the caller's own app.b026_vendor_accounts row in that org, gated by vendor_workbench + app.b026_accounts_enabled + effective brand_v3; never a job or document token. The writer updates only vendor_profiles.address (and current_version/updated_at), appends one vendor_profile_versions row carrying the current seal reference forward, writes one audit_log row and one ledger row. No existing function, table grant, policy, column, constraint, flag or data change; 0 outbound. Not RPC-exposed.",
  },
  "supabase/migrations/20261116210000_b110_case_share.sql": {
    addOnly: true,
    reason: "B-110 CASE-SHARE (GS-32 ven-copy-link + share-expired; VEN-25, MGT-124-AC1..AC3, MGT-124-AC6 = GS-54, OWN-32): one read-only share link per case. Adds one private table app.case_shares (RLS on, all privileges revoked from PUBLIC/anon/authenticated/service_role; one live link per case by a partial unique index) and migration-owned SECURITY DEFINER functions with search_path pg_catalog, pg_temp: service-only gateways app.b110_vendor_share (B-105 case bearer, closed case with an issued or voided document), app.b110_staff_share and app.b110_staff_revoke (admin/manager via app.b026_account_staff), app.b110_share_view and app.b110_share_photo (public read by the share link; no document PDF is served publicly), plus internal helpers app.b110_enabled, app.b110_expires_at, app.b110_live and app.b110_share_for with no EXECUTE for any API role. Expiry = greatest(last copy, last document issued/voided) + 2160 hours; staff create/copy/revoke require a closed case with an issued or voided document (revoke: closed). Gate: vendor_docs_v3 + effective brand_v3 + vendor_link + vendor_dispatch + vendor_documents (no flag seeded here). Audit rows on create/copy/revoke. No existing function, table grant, policy, column, constraint, flag or data change; 0 outbound. Not RPC-exposed.",
  },
  "supabase/migrations/20261116180000_b109_shared_meter.sql": {
    addOnly: false,
    reason: "B-109 ADV-METER (GS-53 = A; MGT-90-AC4…AC6). Not add-only by the table rule (a new table with NOT NULL columns and CHECK/UNIQUE/FK constraints; seeds the new shared_meter platform setting OFF with ON CONFLICT DO NOTHING), though old code never touches it: app.b109_shared_meter_configs (versioned per property, effective from the next month; RLS on, no application grants) and three migration-owned VOLATILE service-only SECURITY DEFINER gateways (search_path=pg_catalog,pg_temp; EXECUTE to service_role only): app.b109_shared_meter_save (native admin/manager; env/live tuple, live session, shared_meter org+platform flag; idempotent request_id; audit_log row), app.b109_shared_meter_view and the read-only app.b109_shared_meter_split preview (even / days occupied / one property-scoped meter per space with measured readings bound to it, else ambiguous_meters / missing_readings / estimated_readings; remainder to the first space). Replay is resolved before mutable space checks and compares space-id sets. No price column (stays in 電費規則); no bill, invoice or utility run is written.",
  },
  "supabase/migrations/20261116170000_b076a_phone_history.sql": {
    addOnly: true,
    reason: "B-076a (narrow first slice of B-076) / mgr-history-direct (Round 7 batch 4, MGT-76-AC3/AC12): one new migration-owned VOLATILE service-only SECURITY DEFINER read gateway app.b076a_phone_history (search_path=pg_catalog,pg_temp; EXECUTE to service_role only). Admission: env/live tuple, live auth session, active native admin/manager of the live org, tenant_directory_edit org+platform flag, non-archived tenant contact of this org. Reads only audit_log contacts updates with the B-015 reason joined to app.b015_edit_commands and profiles; numbers masked in SQL (Taiwan mobile 09xx‑•••‑xxx; otherwise a 3-digit tail only from 8+ digits, else fully masked). No table, grant, policy, flag or data change.",
  },
  "supabase/migrations/20261116160000_b105_vendor_case.sql": {
    addOnly: true,
    reason: "B-105 / R9-VEN Round 7 batch 3 (GS-25, GS-26, GS-27, GS-49, GS-51; MGT-104-AC2/AC4): vendor case accept/decline and before/after photo sets on /v/[token]. Adds B-105's own default-OFF gate (platform_settings.vendor_job_v3 seeded {enabled:false, allowed_org_ids:[]} with ON CONFLICT DO NOTHING; no existing value changed), one private table app.b105_vendor_job_decisions (RLS on, all privileges revoked from PUBLIC/anon/authenticated/service_role), and migration-owned SECURITY DEFINER functions with search_path pg_catalog, pg_temp: service-only gateways app.b105_vendor_case (read), app.b105_vendor_case_admitted (admission probe), app.b105_vendor_decide and app.b105_vendor_attach_photo (writes), plus internal helpers app.b105_enabled, app.b105_read_job and app.b105_vendor_write_job with no EXECUTE for any API role. Admission is the token bearer (app.open_vendor_job) plus the enhanced case-collaboration link rules; the attach writer inserts one files row and one ticket_attachments row (this job, non-internal, phase before/after) in a single statement while the case is open and accepted, and refuses every existing object it does not own. No existing function, table grant, policy, column, constraint or data change; flags stay OFF; 0 outbound. Not RPC-exposed.",
  },
  "supabase/migrations/20261116150000_lpq21_sequence_grants.sql": {
    addOnly: false,
    reason: "LPQ-21 / B-108 (Ron 2026-11-16 「LPQ-21 併入 PR」): REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, PUBLIC, plus ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, PUBLIC (no-op where there is no postgres role; fails closed if the runner cannot act for it). Not add-only (it removes privileges); authenticated/service_role, tables, functions, policies, data and flags unchanged.",
  },
  "supabase/migrations/20261116140000_mf3_deposit_topup.sql": {
    addOnly: false,
    reason: "MF-3 / MGT-151 (MO-TOPUP, Round 7 batch 2). Not add-only by the table rule (a new table with NOT NULL columns, CHECK/UNIQUE/FK constraints), though old code never touches it: one new table app.deposit_settlement_topups (RLS on, no application grants; FK to app.deposit_settlement_records) and two new migration-owned VOLATILE service-only SECURITY DEFINER gateways with search_path=pg_catalog,pg_temp: app.mf3_topup_record (pay.record roles; env/live tuple, live auth session, deposit_settlement org+platform flag; received_on not after the org-local today; one 10^15 minor-unit cap on each entry and on the settlement's total paid; org-scoped request_id idempotency; audit_log row) and app.mf3_topup_view (one version for staff, tenant and owner). No existing object, grant, policy, flag or data change; no payment method column; nothing outbound.",
  },
  "supabase/migrations/20261116120000_pr029_default_privileges.sql": {
    addOnly: false,
    reason: "PR-029 (a), Ron 2026-11-16 ~02:20 PT (relayed): ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, PUBLIC, so new tables stop inheriting the Supabase anon default found on staging. Not add-only (it removes default privileges), but a no-op on databases without a postgres role (CI/local) and fails closed if the current user cannot act for postgres. Existing table grants, authenticated/service_role defaults, sequences, functions, policies, data and flags unchanged.",
  },
  "supabase/migrations/20261116100000_b063_vendor_workbench.sql": {
    addOnly: true,
    reason: "B-063 / VEN-14 (V-HOME, V-JOBS, V-RECV): one new migration-owned VOLATILE service-only SECURITY DEFINER read gateway, app.b063_vendor_workbench(text,uuid): the signed-in vendor's own confirmed, non-tombstoned linked jobs in one organization (place name, recorded amount still waiting, whether the job page can open). Admission copies app.b026_vendor_account_history's job read verbatim (app.b026_account_actor session actor, account/contact predicates, app.b026_accounts_enabled) plus the one organization and its own default-OFF organizations.feature_flags.vendor_workbench (strict boolean true; no platform seed). Waiting = the vendor's own reported job cost once the company confirmed it (repair_vendor_jobs.confirmed_at) minus the vendor's own B-025 received marks, zero once an issued receipt exists; an unconfirmed report is not shown. Never returns a token. ACLs apply only to this new function (EXECUTE to service_role only); no existing function, table grant, policy, column, data or flag changes; no writes. Fixed pg_catalog, pg_temp search_path. Not RPC-exposed.",
  },
  "supabase/migrations/20261115200000_b093_owner_decided.sql": {
    addOnly: true,
    reason: "B-093 / OWN-35 (RO-DECIDED): two new migration-owned VOLATILE service-only SECURITY DEFINER read gateways, app.b093_owner_decided (keyset page of the owner's own decided estimates) and app.b093_owner_decided_ticket (one ticket's decided versions and status). Admission copies app.b013_owner_history: env/live tuple, app.b013_actor, app.b013_approvals_enabled and the PR-015 org-local current property-owner predicate, plus decided_by = actor. ACLs apply only to these new functions (EXECUTE to service_role only); no existing function, table grant, policy, column, data or flag changes; no writes. Fixed pg_catalog, pg_temp search_path. Not RPC-exposed.",
  },
  "supabase/migrations/20261115190000_pr026_revoke_default_auth_grants.sql": {
    addOnly: false,
    reason: "PR-026 (a), Ron 2026-11-15 20:44 PT: REVOKE ALL ON nine public tables (auth_challenges, auth_login_attempts, auth_password_resets, auth_sessions, lease_signed_pdfs, listing_terms, month_closes, sample_marks, user_mfa) FROM anon, PUBLIC — Supabase default grants found on staging that main never grants. Not add-only (it removes privileges), but a no-op on databases built from main; RLS stays ON; authenticated/service_role untouched; no data, policy or flag change.",
  },
  "supabase/migrations/20261115180000_b101_vendor_line_match.sql": {
    addOnly: false,
    reason: "B-101 / VEN-31 (Ron 2026-11-15 14:37 PT): vendor LINE sign-in matched to the token job's vendor contact. Adds app.b101_* private gateways and app.b101_vendor_confirmations (RLS on, no application grants), a nullable b035 flow contact pin with a retarget-guard trigger, and LINE provenance on app.b026_vendor_accounts (invite_id may be NULL only with LINE provenance) plus three new link-event reasons. Adds B-101's own default-OFF gate: platform_settings.vendor_line_match seeded {enabled:false, allowed_org_ids:[]} with ON CONFLICT DO NOTHING (no existing value changed) and read with organizations.feature_flags.vendor_line_match inside app.b101_enabled; app.b101_identity_managed(uuid,boolean) blocks the legacy B033 vendor sign-in only while that gate is ON. All new functions SECURITY DEFINER with fixed search_path, service-only EXECUTE. Not add-only: it relaxes an existing NOT NULL, widens existing CHECK constraints, and replaces app.b026_account_candidates and app.b026_link_vendor_job with their B-026 bodies plus one predicate that excludes only B-101-created accounts (invite_id NULL with LINE provenance) from B-026 auto-link; invitation-created accounts keep their B-026 behaviour. Flags stay OFF; no table grants widened; no data or outbound change.",
  },
  "supabase/migrations/20261115170000_b3_owner_pending_terminal.sql": {
    addOnly: false,
    reason: "B-070 3b M1 / B1: replace only PR-015 owner pending body with closed/cancelled exclusion. Existing behavior changes, not add-only. Signature, owner, ACL, history and writers preserved.",
  },
  "supabase/migrations/20261115170100_b3_staff_repair_turns.sql": {
    addOnly: true,
    reason: "B-070 3b M2: one new migration-owned VOLATILE service-only SECURITY DEFINER read gateway. ACL only for new object; no existing objects, tables, flags or data changed.",
  },
  "supabase/migrations/20261115170200_b3_vendor_repair_turn.sql": {
    addOnly: true,
    reason: "B-070 3b M3: one new token-only VOLATILE service-only SECURITY DEFINER read gateway. Locks for admission, no business writes or existing privilege changes.",
  },

  "supabase/migrations/20261115160000_b104_vendor_b013_read_helpers.sql": {
    addOnly: true,
    reason: "B-104 / PR-024(a): creates three new service-only STABLE SECURITY DEFINER scalar read helpers in app for current repair version, vendor command existence and latest appointment event. Add-only: ACLs apply only to these new functions; no existing function, table grant, policy, column, data or flag changes. Migration role retains ownership; fixed pg_catalog, pg_temp search_path and org-scoped non-null inputs. Not RPC-exposed.",
  },
  "supabase/migrations/20261115120000_pr012_drop_staging_only_objects.sql": {
    addOnly: false,
    reason: "PR-012 (a), Ron 2026-11-15 11:42 PT: DROP POLICY IF EXISTS files.receipt_file_read and DROP FUNCTION IF EXISTS app.read_request_session(text,text,text,text) — two staging-only objects never in main (no code or object depends on them). No-op on databases built from main; on staging it removes an extra permissive SELECT policy and an unused SECURITY DEFINER reader. No data change.",
  },
  "supabase/migrations/20261115130000_b013_current_owner_authority.sql": {
    addOnly: false,
    reason: "PR-015 / B-080 Tier 2: CREATE OR REPLACE only the two readers app.b013_owner_pending and app.b013_owner_history with their prior bodies plus the org-local date property-owner authority predicate, same as the existing decision function. Preserves signatures, SECURITY DEFINER, search_path, snapshot designation and service-only EXECUTE. Leaves app.b013_decide_estimate unchanged, including its org-local authorization, lock_timeout=3s, replay and ACLs. Not add-only because it tightens existing reader authorization behavior and reasserts privileges. No table, column, data, flag or outbound change.",
  },
  "supabase/migrations/20261121120000_mgt136_line_relink_event.sql": {
    addOnly: false,
    reason: "MGT-136-AC6 (Brand 3.0 Round 9, OQ-119 = A; Ron 2026-11-21): widens the app.b026_vendor_link_events reason CHECK with line_relink (every existing value kept) and CREATE OR REPLACEs app.b101_match with its 20261115180000 body plus one relink predicate (same LINE identity, account not created, earlier own link to this contact) that writes reason line_relink / audit event vendor_line_relink instead of line_first_binding. Same signature, owner, SECURITY DEFINER, search_path and service-only EXECUTE (grants survive CREATE OR REPLACE). Not add-only: it replaces an existing CHECK and changes existing function behaviour. No table, column, policy, grant, flag, data or outbound change.",
  },
  "supabase/migrations/20261121130000_own35_decided_approvals_off.sql": {
    addOnly: false,
    reason: "OWN-35-AC4 (Brand 3.0 Round 9, LPQ-20 = A; Ron 2026-11-21): CREATE OR REPLACEs app.b093_owner_decided and app.b093_owner_decided_ticket with their 20261115200000 bodies minus the repair-approvals short-circuit (approvals OFF still shows the owner own past decisions read only), and the list result gains approvals (app.b013_approvals_enabled). Admission unchanged: env/live tuple, app.b013_actor, org-local current property-owner predicate, decider = actor; other owners and companies stay 42501 / NULL. Same signatures, owner, SECURITY DEFINER, search_path and service-only EXECUTE. Not add-only: it changes existing function behaviour. No table, column, policy, grant, flag, data or outbound change.",
  },
  "supabase/migrations/20261121140000_b064_center_destinations.sql": {
    addOnly: true,
    reason: "B-064 (WB-4) / PLT-43, OWN-29, VEN-16, TEN-50: only NEW migration-owned objects. app.b064_center_session is a SECURITY DEFINER wrapper that CALLS the existing app.b028_center_session (never copies or replaces it) and adds the place, staff unit label and org time zone per row, plus destination ids only on an open (p_mark). app.b064_center_vendor_account(+_enabled) lists the signed-in vendor's own vendor_job rows for jobs confirmed-linked to this account (B-063's job set) behind the B-026 account gate, vendor_workbench and notification_center_v2, locking session, contact, account, link, ticket and job rows FOR SHARE NOWAIT with a post-lock re-check; a mark inserts into the new app.b064_vendor_account_marks, whose DEFERRED constraint trigger re-checks session, link, job expiry and flags at COMMIT. New app.b064_center_cursors. app.b064_vendor_account_orgs / _profile: organization ids only, and the shell name after the flags pass. Private helpers (flags_on, job_ok, actor, context, mark_commit) have no grant; callable functions EXECUTE to service_role only; new tables RLS ON with no grants. No existing function, table, column, grant, policy, flag seed or data changes; table locks only through app.lock_tables_nowait_retry (S3).",
  },
  "supabase/migrations/20261121150000_b088_ten_visit.sql": {
    addOnly: false,
    reason: "B-088 TEN-VISIT (TEN-56-AC1…AC4, AC9; design note r4, Codex-reviewed; CEO Q5 ruling 2026-11-21 16:55 PST). Not add-only by the table rule (two new tables with NOT NULL columns and CHECK/FK/unique constraints; seeds the new tenant_visit platform setting OFF with ON CONFLICT DO NOTHING), though old code never touches them: app.b088_visit_events and app.b088_time_responses (append-only, RLS on, no policies, REVOKE ALL from PUBLIC/anon/authenticated/service_role, immutable-row triggers reusing app.b013_approval_immutable_row). Three new service-only SECURITY DEFINER gateways (app.b088_record_visit and app.b088_respond_time with lock_timeout=3s; app.b088_tenant_visits) and five new internal helpers with no role EXECUTE. Gate: tenant_visit (org override + platform allowlist) AND effective brand_v3. No existing table, column, function, policy, grant or data changes; app.b013_repair_appointments and its writers are unchanged and never written; maintenance_tickets is only row-locked. No outbound.",
  },
  "supabase/migrations/20261121230000_b117_payment_status_values.sql": {
    addOnly: false,
    reason: "B-117 R8-REPORT-EDIT (TEN-53-AC8, AC9a-c; Ron 2026-11-21): ALTER TYPE public.payment_status ADD VALUE IF NOT EXISTS 'withdrawn' and 'replaced'. Nothing in the file uses the values (PostgreSQL refuses to use an enum value in the adding transaction), so every use is in 20261121230001. Not add-only: it changes a live enum type that every payment reader reads. No backfill, default, grant, policy, flag, data or outbound change.",
  },
  "supabase/migrations/20261121230001_b117_report_edit.sql": {
    addOnly: false,
    reason: "B-117 R8-REPORT-EDIT (TEN-53-AC8, AC9a-c; Round 10 batch 2 Q35-Q40; CEO Q6 item flag): on public.payments adds nullable replaces_payment_id and tenant_changed_at with an FK, a partial unique index, three CHECKs (NOT VALID then VALIDATE), a partial index and two triggers (b117_payment_change_guard BEFORE: the B-117 transitions only inside app.b117_change_report, i.e. current_user = that function's owner looked up by OID, PR-062 a; b117_capture_sent AFTER INSERT); CREATE OR REPLACEs app.b010_guard_payment_transition with its 20261104120300 body (lines 11-78) plus one submitted -> withdrawn/replaced branch (same signature, owner, SECURITY DEFINER, search_path; REVOKE restated); adds app.b117_report_changes, app.b117_report_captures, app.b117_report_capture_rows (RLS on, no grants) and app.b117_event_seq (no grants); internal definer helpers app.b117_edit_enabled, app.b117_report_bill_rows (the 收款 reader's row attribution, incl. B-124 S2a: written_off excluded; ended leases only with app.b124_flag_on), app.b117_capture (no EXECUTE grants) and three service-only SECURITY DEFINER gateways app.b117_change_report, app.b117_capture_report and app.b117_withdrawn_notices (EXECUTE to service_role only; the notices reader is not flag-gated, PR-061 a). Not add-only: new constraints and triggers on an existing table and a replaced trigger function. No policy, existing grant, seed, flag value, data or outbound change; the tenant_report_edit item flag has no seeded row (missing = OFF).",
  },
  "supabase/migrations/20261121180000_b066_estimate_versions.sql": {
    addOnly: false,
    reason: "B-066 / VF-2 (VEN-19-AC2, AC4, AC8, AC10, AC11, AC12; MGT-123-AC1, AC6, AC7; design note r3.1, Codex r4 PASS). Not add-only: a rewrite of existing behavior. CREATE OR REPLACE of three existing service-only SECURITY DEFINER jsonb readers, each an exact copy of its only definition plus enumerated additions (src/server/b066-estimate-versions.test.ts strips each addition exactly once and compares the rest byte for byte): app.b026_vendor_estimate_context (+ 'timezone', + 'versions' = this vendor job's own versions with a per-job number, no threshold, owner identity, ticket-level number or decided_by; the owner's reason only on a returned head), app.b026_manager_estimates (+ 'submittedAt', 'timezone', 'jobVersionNo', 'vendorJobId', 'vendorName' per row) and app.b105_vendor_case (+ one variable, one IF block and the key 'estimate': this job's own latest version on an open case, NULL when closed, EST off or none; 'workAllowed' = app.b013_dispatch_allowed). Same signatures, return type, owner, SECURITY DEFINER, search_path and grants (REVOKE/GRANT restated verbatim). New aliases never reuse a declared PL/pgSQL variable. No table, column, constraint, policy, trigger, grant, flag seed or data change. Old Workers ignore the added keys. 0 outbound.",
  },
  "supabase/migrations/20261121200000_b124_lease_end_dunning_stop.sql": {
    addOnly: false,
    reason: "B-124 S1 (MGT-157-AC1/AC5/AC6; Ron 2026-11-22 Q4/Q5/Q6, PR-055 (a), PR-057 (a)). CREATE OR REPLACE of app.b010_schedule_rent, app.b028_claim_scheduled and app.b037_event_reason from their live definitions, each with one read-only predicate after its single `l.terminated_on IS NULL`: still dunned while moved_out_on IS NULL OR moved_out_on >= the org-local date (the later of the caller's instant and clock_timestamp()). Fail closed: each body must hash to the reviewed preimage and its behaviour-relevant pg_proc metadata (incl. STRICT, leakproof, parallel, cost/rows, SET clauses, non-owner grants) must equal the reviewed values, and the owner must be the role applying the migration (current_user), before the rewrite; after it, the body must equal the preimage plus the predicate, hash to the reviewed post-image, and keep metadata and owner. Same signatures, SECURITY DEFINER, search_path and grants. The legacy claim fence app.b010_fence_legacy_reminders is not touched. Not add-only: it changes existing function behaviour. No lock statement, table, column, policy, grant, flag, data or outbound change.",
  },
  "supabase/migrations/20261119120000_b010_review1_fix_forward.sql": {
    addOnly: false,
    reason: "B-010 fix-forward (CEO D3 YES 2026-11-19 12:10 PST): lands PR #34's review-1 + BLK-MAC-02 definitions (50d89c46) without editing applied 20261106020000. SET NOT NULL on app.b010_payment_confirmations.confirmed_via behind a fail-closed NULL guard; CREATE OR REPLACE of app.b010_confirmations_immutable and app.b010_emit_payment_event; DROP of the 6-arg app.b010_record_confirmation and the unpinned app.b010_confirmation_audit(uuid) with 3-arg replacements (audit keeps the B-056 pause predicate); new definer helpers app.b010_lock_owner_payment_context, app.b010_authorize_owner_payment_confirm and app.b010_owner_collected_payments with REVOKE from PUBLIC/anon/authenticated and EXECUTE to service_role. Not add-only because of the DROPs, the NOT NULL and privilege statements. No row rewritten, no enum or flag change (payment_results_v2 stays OFF), no outbound, no delete.",
  },
  "supabase/migrations/20261114000000_b056_pr3a_pause_predicate.sql": {
    addOnly: false,
    reason: "B-056 PR-3a: adds nullable app.b056_org_trials.kept_member_id (composite FK to org_members ON DELETE RESTRICT), changes the b056_org_trials org FK from ON DELETE CASCADE to ON DELETE RESTRICT (#139 GO fix-forward), adds definer-only app.b056_member_paused(org,user) (EXECUTE revoked from PUBLIC/anon/authenticated, granted to service_role), and CREATE OR REPLACEs app.is_member, app.has_role, app.b010_confirmation_audit, app.b010_lock_payment_context, app.b017_denied_orgs and the API-reachable definer helpers app.b008_capture_first_period, app.b017_effective, app.b017_invite_guard, app.b017_member_guard, app.b027_scope, app.b015_edit_context and public.esign_version_guard with their current bodies plus AND NOT app.b056_member_paused(m.org_id, m.user_id) on each active-membership test; grants and owners unchanged. With pricing_trial OFF (seed) the predicate is a constant false, so every changed function returns what it returned before. Not add-only because of the FK change, CREATE OR REPLACE of live RLS helpers and privilege statements. No row rewritten, no enum or flag change, no outbound, no delete.",
  },
  "supabase/migrations/20261114100000_b042_fix_forward.sql": {
    addOnly: false,
    reason: "B-042 fix-forward (CEO GO on #143): CREATE OR REPLACE of app.b042_flag_on and app.b042_session_pin_ok with the same signatures; today_dash now also requires today_home, and the recorders require a transaction pinned to the live org (a missing pin was accepted before). Privileges re-asserted (REVOKE ALL, EXECUTE to service_role only). No table, column, policy, enum or flag-value change; flags stay OFF and nothing in the app calls these functions yet. Not add-only: it tightens existing function behavior.",
  },
  "supabase/migrations/20261113220000_b042_today_home_schema.sql": {
    addOnly: false,
    reason: "B-042 PR-1 (narrowed): seeds default-OFF today_home and today_dash with ON CONFLICT DO NOTHING; adds app.b042_first_logins and app.b042_invite_shares (CHECKs, ENABLE+FORCE RLS, no policies, REVOKE ALL incl. service_role = definer-only) and six app-schema functions (flag check, session-pin check, first-login record/seen, invite-share record, org-shared; sample_marks excluded) with EXECUTE to service_role only. Not add-only because of constraints and privilege statements. No existing-table, B-040, B-028 or funnel change; no outbound; no delete.",
  },
  "supabase/migrations/20261113210000_b056_c0_legacy_classifier.sql": {
    addOnly: false,
    reason: "B-056 C-0: one SECURITY DEFINER function app.b056_classify_legacy(org, actor) with REVOKE ALL from PUBLIC/anon/authenticated/service_role and EXECUTE to service_role only; when called (ops runbook, before first pricing_trial ON) it inserts one app.b056_org_trials row + one audit_log row per org, idempotent, never overwrites. Not add-only because of privilege statements. No table/column/enum/flag change; no outbound; no delete.",
  },
  "supabase/migrations/20261113200000_b056_trial_engine_schema.sql": {
    addOnly: false,
    reason: "B-056 PR-1: seeds default-OFF pricing_trial (enabled false, empty allowlist) with ON CONFLICT DO NOTHING; adds app.b056_org_trials and app.b056_banner_dismissals (CHECK constraints, ENABLE+FORCE RLS, no policies, REVOKE ALL from PUBLIC/anon/authenticated/service_role = definer-only) and six app-schema functions (flag check, plan facts, trial end, start trial, dismiss banner, dismissed kinds) with EXECUTE to service_role only; start writes one audit_log row. Not add-only because of new table constraints and privilege statements. No existing-table, enum, plan_tier or FREE_UNITS change; no outbound; no delete.",
  },
  "supabase/migrations/20261113100000_c4_free_units_default_5.sql": {
    addOnly: false,
    reason: "C4 billing change (Ron 2026-11-13): ALTER partner_codes.free_units DEFAULT 4 -> 5 for newly inserted partner codes only. No existing row rewritten (issued partner allowances keep their stored value), no privilege/RLS/policy/flag change, no outbound. Not add-only because it alters an existing column default.",
  },
  "supabase/migrations/20261112100000_advisor_rls_stop_bleed.sql": {
    addOnly: false,
    reason: "ENABLE RLS (no policies, not FORCE) and REVOKE ALL from anon and authenticated on seven existing tables (partner_codes, firm_partner_prices, firm_price_overrides, signup_verifications, signup_drafts, funnel_events, upgrade_requests); adds app.owner_lease_tenants() and CREATE OR REPLACE / ALTER VIEW so owner_lease_tenants and tenant_lease_picker are security_invoker; UPDATE unused signup_verifications.expires_at (never DELETE) plus one audit_log insert. Not add-only because it changes privileges, enables RLS on existing tables, replaces an existing view, and rewrites existing rows. No FORCE RLS, no mail or SMS, no flag or FREE_UNITS change.",
  },
  "supabase/migrations/20261112010000_b045_pricing_interim.sql": {
    addOnly: false,
    reason: "Seeds default-OFF pricing_interim (enabled false, empty allowlist) with ON CONFLICT DO NOTHING. Adds public.pricing_apply_requests (NOT NULL, CHECK on plan, ENABLE+FORCE RLS) and three app-schema SECURITY DEFINER functions (submit/list/set paid_received) with REVOKE ALL from PUBLIC/anon/authenticated and GRANT to service_role and CURRENT_USER. Not add-only because of new table constraints and privilege changes. No existing-table rewrite, no outbound, no billing.ts / FREE_UNITS change.",
  },
  "supabase/migrations/20261110220000_b002_move_out_notice_admission.sql": {
    addOnly: true,
    reason: "Seeds default-OFF move_out_notice (enabled false, empty allowlist) with ON CONFLICT DO NOTHING. No functions, tables, grants, constraints, or data backfill. The Worker var MOVE_OUT_NOTICE_ENABLED remains the global kill switch.",
  },
  "supabase/migrations/20261110210000_b003_payee_protected_nickname_only.sql": {
    addOnly: false,
    reason: "rewrites app.payee_bank_guard so that on a protected/assigned payee account, legacy authenticated/service_role updates may change only nickname and updated_at (B-1 / MGT-04 / TEN-06); bank_code, branch_code, bank_name, account_last5, currency, show_to_tenants and every other column still 42501 / gateway-only; REVOKE reapplied. Not add-only because it changes existing trigger function behavior.",
  },
  "supabase/migrations/20261110200000_b003_payee_legacy_write_guard.sql": {
    addOnly: false,
    reason: "rewrites app.payee_bank_guard so legacy non-payee updates on a protected/assigned account succeed (CB2 / MGT-04); still blocks payee-field writes, identity/property/archive moves, and DELETE of protected rows; REVOKE reapplied. Not add-only because it changes existing trigger function behavior.",
  },
  "supabase/migrations/20261110100000_unit_line_invite.sql": {
    addOnly: false,
    reason: "Adds private unit invite secrets, bindings and impostor-flag tables with RLS FORCE, a C-12 single-unit guard, service-only SECURITY DEFINER gateways (issue/rotate/accept/remove/include_on_lease) and a default-OFF unit_line_invite flag. Constraints and privilege revokes require Class B review. No existing identity, lease entitlement or outbound transport change.",
  },
  "supabase/migrations/20261110110000_unit_line_invite_seat_cap.sql": {
    addOnly: false,
    reason: "Follow-up to 20261110100000: revokes extra live invite secrets, adds a partial unique index (one live secret per unit), CREATE OR REPLACE of unit_line_issue/rotate/accept/include_on_lease with per-unit row locks and a function-level seat check, and a BEFORE trigger on app.unit_bindings that enforces the 4-seat cap even on direct inserts. Privilege REVOKE/GRANT on the replaced functions. Not add-only because it rewrites existing functions, updates existing secret rows, and adds a uniqueness constraint plus privilege changes.",
  },
  "supabase/migrations/20261110120000_unit_invite_display.sql": {
    addOnly: false,
    reason: "New raw-token display table for reprinting the live /join path, plus store helper and revoke-triggered delete; REVOKE/GRANT, FORCE RLS, and a trigger on the existing secrets table mean it is not add-only. No change to identity, seat cap, accept, or flag defaults.",
  },
  "supabase/migrations/20261109061000_b010_recipient_payer_check.sql": {
    addOnly: false,
    reason: "Closes the b010 co-tenant payer gap: CREATE OR REPLACE app.b028_center_recipient_valid from its live post-S3 body, adding in the b010_event_id branch a payment_% + tenant payer check (payments.payer_contact_id joined via b010_source_events.payment_id = NEW.contact_id, and that payer contact's user_id = NEW.principal_user_id) that fails closed with 23514 'Invalid recipient', mirroring the neutral_source contract so a non-payer co-tenant can no longer receive a payment_* center event. Non-tenant (staff) b010 recipients, neutral_source, rent_*, vendor_job and the lock_tables_nowait_retry contacts lock are unchanged; signature, SECURITY DEFINER, search_path, owner and the REVOKE-from-PUBLIC/anon/authenticated/service_role grant pattern preserved. No table, column, flag or data change.",
  },
  "supabase/migrations/20261107150000_s3_bounded_share_locks.sql": {
    addOnly: false,
    reason: "BLK-MAC-17: adds two private invoker helpers (EXECUTE revoked from PUBLIC/anon/authenticated/service_role): app.lock_tables_bounded (bounded LOCK TABLE wait, lock_timeout max(2s, deadlock_timeout+1s), deadlock re-raised as 55P03) and app.lock_tables_nowait_retry (bounded NOWAIT retry, jittered, ~2s budget, never queues). Re-creates 28 existing functions from their current definitions with only their 37 single-shot table-level LOCK TABLE ... NOWAIT statements replaced: per statement, 29 use the bounded wait (first-lock platform_settings SHARE gateways and ACCESS SHARE/ROW EXCLUSIVE requests) and 8 use the NOWAIT retry (every SHARE request reachable after row/write locks: b017_old_source_insert, b017_occurrence_valid, b028_center_recipient_valid, b017_resolution_admit, b028_center_session, b013_owner_view's regional_defaults lock, and the flag helpers b028_delivery_enabled and b033_line_enabled reached from LINE push paths after row pins); fails closed on any count/ownership mismatch. A concurrent autovacuum/analyze or vacuum truncation is waited out (or retried past) instead of an immediate 55P03; a long holder still yields a bounded 55P03. Owners, grants, proconfig and row-level NOWAIT locks unchanged; the three B-010 polling functions keep NOWAIT. No table, column, flag or data change.",
  },
  "supabase/migrations/20261107151000_s3_b013_mutator_lock_timeout.sql": {
    addOnly: false,
    reason: "BLK-MAC-24: ALTER FUNCTION ... SET lock_timeout = '3s' on the six B-013 repair mutators (submit/decide/emergency/appointment session mutators from 20261107120000, vendor appointment and reminder), so a held parent row yields a bounded 55P03 instead of an unbounded wait. Bodies, owners, grants and search_path unchanged. No table, column, flag or data change.",
  },
  "supabase/migrations/20261107133000_b031_upload_recovery.sql": {
    addOnly: false,
    reason: "Adds private upload batch/item tables with NOT NULL columns, CHECK and unique constraints, RLS, restricted SECURITY DEFINER gateways and a default-OFF upload recovery flag. Old code does not read or write them.",
  },
  "supabase/migrations/20261107120000_b028_repair_context_integrity.sql": {
    addOnly: false,
    reason: "Drops and recreates the four B-013 session mutators (submit/decide/emergency/appointment) with (p_live, p_env) after p_org; bodies unchanged apart from a private actor helper binding the selected environment/live-org tuple and request principal, and a private photo helper requiring real owner-visible same-org/same-ticket photos. Adds a validated composite appointment->vendor-job (org_id, ticket_id, id) foreign key. Old callers of the dropped signatures fail. Same service_role grants; rollout defaults OFF.",
  },
  "supabase/migrations/20261107080000_b028_notification_event_producers.sql": {
    addOnly: false,
    reason: "New private notification event and recipient tables with NOT NULL, CHECK and composite org foreign keys, immutable triggers, service-only producer/message gateways, an internal shared delivery row write, an OFF->ON transition ledger with AFTER triggers on platform_settings/organizations (write only on delivery-flag ON transitions), CREATE OR REPLACE of b028_delivery_enqueue (same body, shared row write) and b028_delivery_claim (same body plus a stale producer-attempt sweep), and privilege revokes. Rollout defaults OFF.",
  },
  "supabase/migrations/20261107020000_b017_custom_role_governance.sql": {
    addOnly: false,
    reason: "B017 private role authority, immutable revisions, receipts, gated governance/member triggers and restrictive photo/audit RLS. Hosted compatibility remains unproved.",
  },
  "supabase/migrations/20261106140000_b020_tenant_account.sql": {
    addOnly: true,
    reason: "Seeds default-OFF tenant_account_settings; adds private app.b020_data_requests (one open request per kind) and tenant-scoped SECURITY DEFINER session list/revoke and data-request RPCs deriving user/org from auth.uid() and the pin; no existing-table change.",
  },
  "supabase/migrations/20261106130000_b019_tenant_thread_create.sql": {
    addOnly: true,
    reason: "Seeds default-OFF tenant_thread_create and adds a SECURITY DEFINER RPC letting an authorized lease tenant start the lease thread idempotently (existing one-per-lease index; first message id = request id); no table or grant change beyond the RPC.",
  },
  "supabase/migrations/20261106080000_prop04_consent_records.sql": {
    addOnly: true,
    reason: "Adds an authenticated-only SECURITY DEFINER reader of own consent evidence with pinned org/environment scope; no existing-table, writer, flag or backfill changes.",
  },
  "supabase/migrations/20261107060000_b005_unit_qr_signup.sql": {
    addOnly: false,
    reason: "New private unit QR contexts and pending applicants, constraints, RLS and service-only SECURITY DEFINER gateways with revoked direct access. Default OFF; no existing identity or lease entitlement changes.",
  },
  "supabase/migrations/20261106090000_b005_resend_results.sql": {
    addOnly: false,
    reason: "Private durable resend reservations, immutable terminal results, constrained SECURITY DEFINER gateways and revoked direct access; default-OFF simulation only. No existing invitation state is changed.",
  },
  "supabase/migrations/20261107070000_b030_usage_subscription_state.sql": {
    addOnly: false,
    reason: "Adds private plan/subscription/event/assignment tables with CHECK, foreign-key and uniqueness constraints, RLS and privilege revokes; grants role-specific gateway EXECUTE and installs an isolated assignment trigger on maintenance_tickets with audit-based recovery. Strict usage_subscriptions OFF; no real provider or restrictions.",
  },
  "supabase/migrations/20261106110000_b029_usage_events_flag.sql": {
    addOnly: true,
    reason: "Seeds default-OFF usage_events setting only; B-029 hooks use the existing PROP-07 recorder and store.",
  },
  "supabase/migrations/20261106100000_prop07_usage_source_ids.sql": {
    addOnly: true,
    reason: "Adds private append-only app.usage_events (source table/id, dedupe key, sandbox marker), an idempotent service-role SECURITY DEFINER recorder and an admin-only formal summary excluding sandbox; no hooks or callers, no flag (PROP-07 foundation for B-029).",
  },
  "supabase/migrations/20261106230000_b025_legacy_zero_history_seal.sql": {
    addOnly: false,
    reason: "Replaces the service-only legacy seal gateway so zero-history legacy business profiles read their seal from the live profile under the same grant/flag admission; versioned profiles are unchanged. No table, column, grant widening or flag activation.",
  },
  "supabase/migrations/20261106170000_b025_vendor_document_integrity.sql": {
    addOnly: false,
    reason: "Adds private immutable paper-scan siblings with RLS and service-only grant-scoped gateways; adds snapshot-reference guards without backfill or flag activation. Existing profile versions and PDF snapshots are reused.",
  },
  "supabase/migrations/20261106050000_b025_vendor_document_gate.sql": {
    addOnly: false,
    reason: "Adds private append-only vendor received marks, service-only grant-scoped gateways, a default-OFF flag and a receipt INSERT trigger enforcing full payment when enabled (changes legacy insert admission only while ON); no override, backfill or hosted activation.",
  },
  "supabase/migrations/20261106060000_b001_id_sign_gate_flag.sql": {
    addOnly: true,
    reason: "Seeds the default-OFF platform setting id_sign_gate_v2 for the two-level ID switches (B-001 / PROP-US-v03-01); no table, function or grant change; flag OFF keeps the existing ID hard gate.",
  },
  "supabase/migrations/20261107100000_b038_line_repair_pushes.sql": {
    addOnly: false,
    reason: "Additive private repair-push intent/cursor tables with CHECK constraints, RLS and full privilege revokes, service-only definer gateways and a default-OFF line_repair_push setting. Reads committed repair/approval rows only; no trigger, backfill or change to existing repair functions. Privilege revokes require Class B review.",
  },
  "supabase/migrations/20261107090000_b037_line_rent_pushes.sql": {
    addOnly: false,
    reason: "Adds private RLS/REVOKE ALL rent-push claim and evaluated-event tables with composite FKs and CHECK/UNIQUE constraints, seven service-only SECURITY DEFINER gateways plus four ungranted helpers, a same-body replacement of app.b033_push_expire (single-Email and suppression rules for B-037 claims) and a default-OFF line_rent_push setting. No backfill and no change to B-010 producers, B-028 claims or legacy email_log reminders; constraints, privilege revokes and the function replacement require Class B review.",
  },
  "supabase/migrations/20261107105000_b039_line_dispatch_pushes.sql": {
    addOnly: false,
    reason: "Additive private dispatch-event outbox (claim, announcement dependency, backoff) with constraints, RLS, six service-only pinned definer gateways plus an ungranted internal replay classifier (L2 decision pending Class B review); a validated CHECK on notifications constrains only the new vendor dispatch event types; default-OFF line_dispatch_push setting. No backfill or activation.",
  },
  "supabase/migrations/20261107085000_b035_line_vendor_claim.sql": {
    addOnly: false,
    reason: "Additive private job-flow extension with constraints, RLS, pinned definer guard and service-only grants; no existing identity/account data rewrite or activation.",
  },
  "supabase/migrations/20261107050000_b033_line_login_link.sql": {
    addOnly: false,
    reason: "Additive one-time flows, session provenance, private limits, portal gates and service-only LIFF/link gateways. Trusted links no longer require raw provider ids; configuration and privilege changes require Class B review.",
  },
  "supabase/migrations/20261107000000_b033_line_shared_foundation.sql": {
    addOnly: false,
    reason: "Additive LINE foundation with constrained private identity/flow/event/reservation tables, service-only quota usage and gateways, verified-link columns and guard, delivery dedupe, and default-OFF settings. No legacy identity backfill or live transport; constraints and privilege revokes require Class B review.",
  },
  "supabase/migrations/20261106235000_b028_notification_delivery_claims.sql": {
    addOnly: false,
    reason: "New private durable delivery tables with NOT NULL and CHECK constraints, append-only events, service-only gateways and privilege revokes. Existing producers unchanged; rollout defaults OFF.",
  },
  "supabase/migrations/20261106220000_b026_vendor_accounts.sql": {
    addOnly: true,
    reason: "Adds private vendor account invitations, links and immutable correction events, service-only gateways and default-OFF vendor_account setting. No backfill, public table/schema changes or existing function replacement.",
  },
  "supabase/migrations/20261106190000_b026_vendor_estimates.sql": {
    addOnly: false,
    reason: "Adds private immutable vendor estimate provenance, gateways and a default-OFF setting; guards on existing tables restrict scheduling/completion when a persisted estimate lacks approval. Code rollback is compatible for legacy tickets without estimates; persisted estimates remain guarded even with flags OFF, so rollback must preserve B-013 approval handling. No backfill or existing function replacement.",
  },
  "supabase/migrations/20261106231000_b026_closed_job_notification_read.sql": {
    addOnly: true,
    reason: "Adds a service-only sibling vendor notification gateway used only when the in-process vendor-link kill switch is ON; it delegates to app.b028_center_vendor unless the org is enhanced and the ticket closed, where reads are write-free and marks rejected. No table, column, existing function or flag change.",
  },
  "supabase/migrations/20261106070000_prop05_platform_settings_audit.sql": {
    addOnly: true,
    reason: "Adds an AFTER INSERT/UPDATE/DELETE audit trigger on platform_settings writing key/value/description changes to audit_log (PROP-05 override audit); no value, grant or behaviour change.",
  },
  "supabase/migrations/20261106232500_b027_ticket_photo_write_narrowing.sql": {
    addOnly: false,
    reason: "Narrows existing INSERT policies: photo-bucket file rows only for tickets.update roles; portal file/attachment inserts only for non-members; shared-photo id reads only for tickets.update roles. An old Accountant or staff-reporter insert of a ticket photo now fails.",
  },
  "supabase/migrations/20261106232000_b027_ticket_photo_member_read.sql": {
    addOnly: false,
    reason: "Narrows existing member SELECT policies: ticket-photo bucket files and ticket_attachments rows become readable only by tickets.update roles (admin/manager/maintenance); the tenant portal attachment policy keeps only its tenant half. Adds one authenticated definer count function. An old Accountant query reading photo rows now returns no rows.",
  },
  "supabase/migrations/20261106200000_b027_partner_consent_gate.sql": {
    addOnly: false,
    reason: "Adds an OFF consent gate and empty per-company approval setting, a private evidence validator and a guarded replacement of the existing partner-control writer; reuses append-only consents, no legal text/version or allowlist changes.",
  },
  "supabase/migrations/20261106180000_b027_partner_controls.sql": {
    addOnly: true,
    reason: "Adds private partner overrides and immutable events, scoped SECURITY DEFINER read/admin gateways, and two default-OFF settings; no existing grants or production allowlists change.",
  },
  "supabase/migrations/20261021150000_revoke_purge_execute.sql": {
    addOnly: false,
    reason: "REVOKE EXECUTE on purge_due_identity_documents. No column or constraint. service_role keeps EXECUTE.",
  },
  "supabase/migrations/20261022180000_tenant_id_check.sql": {
    addOnly: false,
    reason: "New ID tables, NOT NULL columns, CHECK constraints, a dropped column, triggers, and REVOKE EXECUTE on the six ID helpers. An old insert that omits the new columns or writes verified_by would fail.",
  },
  "supabase/migrations/20261022200000_tenant_id_check_upgrade.sql": {
    addOnly: false,
    reason: "Same ID shape for a database that already ran an earlier copy: NOT NULL, CHECK, dropped functions, a unique index, and the same EXECUTE revokes.",
  },
  "supabase/migrations/20261024100000_revoke_truncate.sql": {
    addOnly: false,
    reason: "REVOKE TRUNCATE from anon and authenticated. No column or constraint. Row DML grants stay.",
  },
  "supabase/migrations/20261025120000_id_consent_notice.sql": {
    addOnly: true,
    reason: "Adds nullable consent_notice_sha256. No default, NOT NULL, or constraint.",
  },
  "supabase/migrations/20261025140000_id_upload_slots.sql": {
    addOnly: false,
    reason: "New id_upload_slots table with NOT NULL columns and CHECK constraints. Old code does not write this table.",
  },
  "supabase/migrations/20261026150000_id_upload_slots_revoke_anon.sql": {
    addOnly: false,
    reason: "REVOKE ALL on id_upload_slots from anon. No column or constraint.",
  },
  "supabase/migrations/20261026160000_id_consent_display_sha.sql": {
    addOnly: true,
    reason: "Adds nullable consent_full_text_sha256 and consent_upload_text_sha256. No default or constraint.",
  },
  "supabase/migrations/20261027120000_id_consent_shown_sha.sql": {
    addOnly: true,
    reason: "Adds the same two nullable sha256 columns when the earlier filename was skipped. No default or constraint.",
  },
  "supabase/migrations/20261027140000_id_anon_revoke.sql": {
    addOnly: false,
    reason: "REVOKE table grants and EXECUTE on the mask and dedupe helpers from anon and authenticated. No column or constraint.",
  },
  "supabase/migrations/20261028120000_id_delete_after_consent.sql": {
    addOnly: false,
    reason: "Replaces id_document_delete_after and rewrites delete_after on live rows. No new NOT NULL or table constraint.",
  },
  "supabase/migrations/20261029130000_id_no_direct_mutate.sql": {
    addOnly: false,
    reason: "REVOKE UPDATE and DELETE on the id tables from PUBLIC, anon, and authenticated. Replaces iddoc_team with a SELECT-only policy. Adds SECURITY DEFINER photo functions and REVOKEs them from anon and authenticated. No new NOT NULL or constraint.",
  },
  "supabase/migrations/20261029140000_id_consent_shown_version.sql": {
    addOnly: true,
    reason: "Adds nullable consent_notice_sha and consented_at. No default, NOT NULL, or constraint. An old insert that omits them still works.",
  },
  "supabase/migrations/20261029150000_id_watermark_copy.sql": {
    addOnly: false,
    reason: "New id_document_wm_objects table uses NOT NULL columns. Replaces id_photo_open so a signed read returns the watermarked copy, and replaces purge_due_identity_documents so both ciphertext objects are deleted. No new constraint on existing tables. An old photo insert that omits the watermarked object still succeeds.",
  },
  "supabase/migrations/20261029160000_lease_close_end_date.sql": {
    addOnly: true,
    reason: "BEFORE trigger fills a null end_date when a lease becomes terminated or cancelled. An end date that is already set stays. No NOT NULL and no new constraint.",
  },
  "supabase/migrations/20261030100000_lock_public_function_execute.sql": {
    addOnly: false,
    reason: "Replaces post_reversal and fn_invoice_recalc with a caller-org check and REVOKEs EXECUTE on trigger and utility functions. Privilege change and a rewrite of existing function bodies.",
  },
  "supabase/migrations/20261030110000_gotrue_confirm_single_use.sql": {
    addOnly: false,
    reason: "New gotrue_confirm_uses table with a NOT NULL primary key, plus REVOKE ALL from PUBLIC, anon, and authenticated.",
  },
  "supabase/migrations/20261030120000_org_scoped_reversal_audit.sql": {
    addOnly: false,
    reason: "Replaces both post_reversal overloads so a cross-org call raises 42501, and replaces app.audit_event to record the session org. Rewrite of existing function bodies.",
  },
  "supabase/migrations/20261030130000_default_function_privileges.sql": {
    addOnly: false,
    reason: "ALTER DEFAULT PRIVILEGES revokes EXECUTE on future public functions from PUBLIC, anon, and authenticated. Privilege change. No existing function body changes.",
  },
  "supabase/migrations/20261030140500_revoke_app_is_member_execute.sql": {
    addOnly: false,
    reason: "REVOKE EXECUTE on app.is_member from PUBLIC and anon. authenticated and service_role keep EXECUTE. Privilege change.",
  },
  "supabase/migrations/20261030150000_revoke_id_photo_lease_close_execute.sql": {
    addOnly: false,
    reason: "REVOKE EXECUTE on fn_id_photo_drop_wm and fn_lease_close_end_date from PUBLIC, anon, and authenticated when those trigger functions exist. Privilege change. Trigger firing is unchanged.",
  },
  "supabase/migrations/20261030150200_vendor_repair.sql": {
    addOnly: false,
    reason: "Creates vendor job and secret tables with constraints and RLS, adds an attachment foreign key, and changes table and function privileges.",
  },
  "supabase/migrations/20261030150300_repair_owner_visibility.sql": {
    addOnly: false,
    reason: "Replaces ticket visibility and income-expense report functions and changes helper execution privileges.",
  },
  "supabase/migrations/20261030150400_ticket_job_type_reserve.sql": {
    addOnly: false,
    reason: "Adds nullable job_type_code and NOT NULL type_fields with a default to maintenance tickets.",
  },
  "supabase/migrations/20261030150500_revoke_public_function_execute.sql": {
    addOnly: false,
    reason: "Revokes PUBLIC execution and grants execution to authenticated and service_role on app helpers.",
  },
  "supabase/migrations/20261030150600_consents.sql": {
    addOnly: false,
    reason: "Creates a constrained consent table with RLS and restricted privileges, append-only triggers, and a consent backfill.",
  },
  "supabase/migrations/20261030150700_vendor_link_sharing_approval.sql": {
    addOnly: false,
    reason: "Adds a check constraint, unique indexes and a constrained shared-photo table with RLS and privilege changes.",
  },
  "supabase/migrations/20261030150800_vendor_onboarding_job_types_receipts.sql": {
    addOnly: false,
    reason: "Creates constrained vendor and job-type tables, seeds catalog data, adds and validates foreign-key and check constraints, and changes privileges.",
  },
  "supabase/migrations/20261030150801_vendor_document_service.sql": {
    addOnly: false,
    reason: "Creates constrained vendor-document grant and PDF tables, changes privileges, and installs immutability triggers.",
  },
  "supabase/migrations/20261030150802_vendor_job_assignment.sql": {
    addOnly: false,
    reason: "Creates a constrained sharing-history table and privileges, and adds triggers that revoke assignments and delete shared-photo projections.",
  },
  "supabase/migrations/20261030150900_esign_core.sql": {
    addOnly: false,
    reason: "Creates constrained e-sign tables with RLS and privilege changes, and adds guards including a lease retention trigger.",
  },
  "supabase/migrations/20261030151100_end_auth_sessions_varchar_fix.sql": {
    addOnly: false,
    reason: "Replaces the auth-session termination function and restricts its execution privileges.",
  },
  "supabase/migrations/20261030151200_id_purge_dry_run_guard.sql": {
    addOnly: false,
    reason: "Changes retention defaults and functions, updates existing document retention dates, and changes purge function privileges.",
  },
  "supabase/migrations/20261030151300_partner_agreement_consents.sql": {
    addOnly: false,
    reason: "Creates a constrained partner-consent table with RLS, restricted privileges and append-only triggers.",
  },
  "supabase/migrations/20261030151301_partner_consent_attestation.sql": {
    addOnly: false,
    reason: "Adds attestation columns and NOT VALID check constraints enforced on new writes.",
  },
  "supabase/migrations/20261030151400_tenant_signed_pdf_read.sql": {
    addOnly: false,
    reason: "Adds a tenant read policy and a gated helper with execution privileges restricted to selected roles. Re-run keeps that policy and helper.",
  },
  "supabase/migrations/20261030151500_paper_lease_versions.sql": {
    addOnly: false,
    reason: "Adds unique, check and foreign-key constraints to signed PDFs and restricts execution of the audit trigger helper. Re-run keeps those constraints and the helper.",
  },
  "supabase/migrations/20261030151600_esign_retention_lifecycle.sql": {
    addOnly: false,
    reason: "Creates constrained retention tables and privilege rules, replaces a retention guard and adds a gated disposal function.",
  },
  "supabase/migrations/20261031090000_id_delete_after_move_out.sql": {
    addOnly: false,
    reason: "Adds a move-out date, replaces the retention function and privileges, and updates existing document retention dates.",
  },
  "supabase/migrations/20261031100000_payee_details.sql": {
    addOnly: false,
    reason: "Adds payee columns, a protected account table, RLS policies, grants and triggers; requires catalog and compatibility review.",
  },
  "supabase/migrations/20261031100100_audit_action_select.sql": {
    addOnly: false,
    reason: "Extends an existing audit enum; requires a committed transaction before dependent migration and compatibility review.",
  },
  "supabase/migrations/20261031100200_tenant_payee_read.sql": {
    addOnly: false,
    reason: "Creates a security-definer function and grants execution; the following hardening migration revokes direct access.",
  },
  "supabase/migrations/20261031100201_b001_esign_internal_helpers.sql": {
    addOnly: false,
    reason: "Creates app-schema context, case, version and audit helpers with organization and environment scoping, repoints SELECT policies, and revokes public-helper execution from PUBLIC, anon, and authenticated.",
  },
  "supabase/migrations/20261031100202_b003_payee_gateway.sql": {
    addOnly: false,
    reason: "Revokes direct table and function privileges, adds assignment guard and service-only audited gateway; requires access and compatibility review.",
  },
  "supabase/migrations/20261031100203_b002_retention_boundary.sql": {
    addOnly: false,
    reason: "Adds nullable database-owned lease provenance and guards; replaces retention, protected photo access, preview and purge functions, and restricts privileges. Enforces fixed policy, transaction ordering and destructive mode boundary. No historical file, original dates, table, column or data is deleted.",
  },
  "supabase/migrations/20261031100204_b004_paper_delivery_boundary.sql": {
    addOnly: false,
    reason: "Replaces tenant PDF visibility helper and adds immutable-version mutation guards with controlled parent-cascade exceptions and privilege changes. Re-run keeps that helper and guard. No historical migration or contract text is changed.",
  },
  "supabase/migrations/20261031100205_b007_deposit_rules.sql": {
    addOnly: false,
    reason: "Ron authorized replacing only leases_deposit_over_cap_requires_override for local/staging. Replaces write enforcement with regional resolution and flag locks, adds metadata guards/functions/privileges and default-OFF rollout setting; no historical SQL, stored data or columns removed.",
  },
  "supabase/migrations/20261031100206_b002_legacy_open_moveout.sql": {
    addOnly: false,
    reason: "Replaces only the database-owned provenance trigger function to recognize a newly observed move-out on an older active open lease. Preserves unknown closed cases, ACLs and published SQL; no data/date backfill or columns removed.",
  },
  "supabase/migrations/20261031100207_b005_onboarding_progress.sql": {
    addOnly: false,
    reason: "Adds default-OFF rollout setting and server-owned onboarding metadata guard/trigger with privilege restrictions; changes authorization for a settings subtree without deleting data or columns.",
  },
  "supabase/migrations/20261031100208_b008_billing_previews.sql": {
    addOnly: false,
    reason: "Seeds a default-OFF guarded billing-preview rollout setting without changing stored invoice amounts or regional formulas.",
  },
  "supabase/migrations/20261031100209_b009_bank_match_decisions.sql": {
    addOnly: false,
    reason: "Adds exact-file source registry and immutable decision tables/constraints plus owner-only gated bank-link write guards, permissions and default-OFF setting. No historical rewrite or duplicate-data backfill.",
  },
  "supabase/migrations/20261031100210_b008_first_period_basis.sql": {
    addOnly: false,
    reason: "Adds nullable versioned first-period source with trusted capture and signing/actor guards, restricted execution and no historical backfill. Existing unknown sources remain legacy full-rent; no data or columns removed.",
  },
  "supabase/migrations/20261031100211_b001_esign_activation.sql": {
    addOnly: false,
    reason: "Adds private transaction-only completion requirements, early parent-lock guard triggers and deferred financial/actor postcondition; restricts helper/table privileges and checks duplicate first invoices. Index creation is moved to 20261031100216, applied outside a transaction; already-applied staging copies retain their index.",
  },
  "supabase/migrations/20261031100212_b010_b028_local_events.sql": {
    addOnly: false,
    reason: "Adds default-OFF private local notification and payment-transition tables with constraints, restricted gateways, deferred financial/event guards and legacy-writer fences; due-email personal preference alone defaults ON. No external delivery or historical backfill.",
  },
  "supabase/migrations/20261031100213_b001_zero_first_invoice.sql": {
    addOnly: false,
    reason: "Replaces only the deferred completion financial postcondition to support Ron-approved explicit zero-total first invoice with no ledger transaction, entries or payment allocations and actual-actor no_amount_due audit; preserves positive branch; has no dependency on the b001 move-in invoice index (built concurrently in 20261031100216).",
  },
  "supabase/migrations/20261031100214_b011_handover_records.sql": {
    addOnly: false,
    reason: "Adds default-OFF private versioned handover/evidence/reply/upload-intent and durable cleanup tables with composite constraints, restricted privileges and immutable guards. No historical migration or financial/retention date rewritten.",
  },
  "supabase/migrations/20261031100215_b028_center_foundation.sql": {
    addOnly: false,
    reason: "Adds independent default-OFF private typed notification center events/entitlements/read markers/cursors and restricted authorization gateways, immutable/source guards and deferred expiry checks; no producer grant or historical backfill.",
  },
  "supabase/migrations/20261031100216_b001_invoices_index_concurrently.sql": {
    addOnly: false,
    reason: "Enforces live move-in invoice uniqueness with a concurrent partial unique index, duplicate preflight and invalid-index retry cleanup. Requires psql without a transaction wrapper; preserves an existing valid staging index.",
  },
  "supabase/migrations/20261031100217_b010_b028_source_foundation.sql": {
    addOnly: false,
    reason: "Adds private typed-source/provenance/resolution tables, extends the exact center source constraint and replaces guards/read predicates with backward-compatible typed branches; changes owner-only functions and grants no new application source authority. Existing source bytes unchanged; no backfill or production activation.",
  },
  "supabase/migrations/20261031100218_b015_tenant_directory_edit.sql": {
    addOnly: false,
    reason: "Adds a default-OFF private hash-only contact-edit command table, scoped cascade constraints, immutable and deferred authorization guards, and fixed service-only edit/view/status/close/final-check gateways with restricted grants. No legacy contact, login identity, historical source or financial rows are rewritten.",
  },
  "supabase/migrations/20261031100220_b013_owner_repair_policy.sql": {
    addOnly: false,
    reason: "New private owner-policy roots, immutable revisions and command tables with NOT NULL/CHECK/FK constraints and restricted service-only functions. Existing property override values are retained unchanged; no public repair workflow trigger or estimate/dispatch authority. Default-OFF platform control and explicit authorized default-change audit only."
  },
  "supabase/migrations/20261031100221_b013_owner_repair_override.sql": {
    addOnly: false,
    reason: "Adds restricted service-only property-override change/status/close/final-check functions using the existing public column and private immutable revision/command tables. Changes restricted privileges and the explicit authorized write path; no historical values rewritten, new tables, public workflow triggers or estimate approval/dispatch authority."
  },
  "supabase/migrations/20261031100222_b004_reason_no_pii.sql": {
    addOnly: false,
    reason: "Rejects email-shaped and long digit-run replacement reasons and records only a safe reason on the replacement audit. Existing safe reasons stay. No column removed.",
  },
  "supabase/migrations/20261031100223_b004_reason_codes.sql": {
    addOnly: false,
    reason: "Restricts replacement reasons to a fixed code set and records only that code on the replacement audit. A non-code row stops the migration. The zero-row update to other changes nothing. No column removed.",
  },
  "supabase/migrations/20261104120300_b010_flag_first_locks.sql": {
    addOnly: false,
    reason: "Check B-010 rollout flags before locks and bound enabled-path lock retries.",
  },
  "supabase/migrations/20261031100224_b004_archived_lease_signed_pdf.sql": {
    addOnly: false,
    reason: "Rejects a new signed PDF when the lease property, unit, or room is archived. The check runs before insert, so no version row or replacement audit is written. Re-run keeps the same guard.",
  },
  "supabase/migrations/20261031100225_b009_decision_reason_codes.sql": {
    addOnly: false,
    reason: "Restricts bank-match decision reasons to a fixed code set and rewrites any other stored reason to other. The append-only trigger is restored after that rewrite. Re-run keeps the same check.",
  },
  "supabase/migrations/20261104120000_b007_deposit_fixes.sql": {
    addOnly: false,
    reason: "Replaces resolve_deposit_rule, fn_lease_deposit_check and app.b007_lock_deposit_policy to preserve legacy deposit compatibility and bound policy lock waits. No columns or constraints changed; old Worker compatible.",
  },
  "supabase/migrations/20261104120100_b002_retention_compat.sql": {
    addOnly: false,
    reason: "Restores legacy nullable photo-gate arguments with explicit scope checks, backfills known fixed-term retention origins, and extends origin capture for later end-date edits. Rewrites functions and existing rows; unknown closed origins remain held.",
  },
  "supabase/migrations/20261104120200_b005_invitations_audit_mask.sql": {
    addOnly: false,
    reason: "Replaces the invitations audit trigger function; no table/column change; old Worker compatible.",
  },
  "supabase/migrations/20261104120400_b009_bank_match_owner.sql": {
    addOnly: false,
    reason: "Bank-match direct-write guard trusts only the table-owner login without role switch; no table/column change; old Worker compatible.",
  },
  "supabase/migrations/20261105120500_prop09_deposit_settlement.sql": {
    addOnly: false,
    reason: "Adds private deposit settlement header/line/evidence/confirmation/payment tables with RLS, restricted service_role grants and composite FKs; no flag seed; no historical rewrite.",
  },
  "supabase/migrations/20261106010000_b009_bank_match_decisions.sql": {
    addOnly: true,
    reason: "Adds private row-identity registry for overlapping CSV re-import dedupe, request-id replay columns and one-effective-match unique indexes on bank decisions. Additive; no backfill; bank_matching stays OFF.",
  },
  "supabase/migrations/20261105140000_b011_deposit_settlement_writers.sql": {
    addOnly: false,
    reason: "Tightens deposit_settlement_* with same-lease charge FK, same-settlement evidence FK, payment request_id idempotency, revisions table, and deposit_settlement flag seed OFF; no historical rewrite.",
  },
  "supabase/migrations/20261105160000_prop11_repair_cost_foundation.sql": {
    addOnly: false,
    reason: "Adds six private repair cost and tenant due component tables with RLS, service_role SELECT/INSERT plus column-level UPDATE (no DELETE), and org-scoped FKs; statement-line reference is soft with consumer org checks required; no flag seed, existing-table changes or money movement.",
  },
  "supabase/migrations/20261105170000_b013_repair_approval_state.sql": {
    addOnly: false,
    reason: "Adds seven private app.b013_* repair approval state tables (immutable history, RLS, REVOKE ALL incl. service_role) and service-only SECURITY DEFINER gateways that fail closed while repair_approvals/vendor_dispatch are OFF; no flag seed, existing-table changes or money movement.",
  },
  "supabase/migrations/20261105180000_b021_repair_approval_reads.sql": {
    addOnly: false,
    reason: "Adds three service-only SECURITY DEFINER readers with org/environment/session scope and flag-OFF empty results, plus a private appointment-to-job org/ticket invariant trigger; no tables, table grants, flag seed or money movement.",
  },
  "supabase/migrations/20261105190000_b024_vendor_completion_reason.sql": {
    addOnly: false,
    reason: "Adds immutable appointment response_reason checks, replaces the staff signature with a trailing default, and adds a service-only token-scoped vendor gateway with replay and flag-OFF rejection; no table grants, flag seeds or ticket status changes.",
  },
  "supabase/migrations/20261107170000_s3_b026_photo_refs.sql": {
    addOnly: false,
    reason: "CREATE OR REPLACE of app.b026_submit_vendor_estimate (same signature, owner, SECURITY DEFINER, search_path, grants); the stored evidence check now calls the private B-028 app.b028_repair_photo_refs (same org/ticket, private-bucket file, not internal) instead of the shape-only app.b013_photo_refs. Vendor-job allowlist and its 42501 precedence unchanged; no table, column, flag or grant change; old Worker compatible.",
  },
  "supabase/migrations/20261107160000_s3_contacts_user_id_guard.sql": {
    addOnly: false,
    reason: "Adds a private SECURITY DEFINER trigger on contacts that refuses anon/authenticated changes to user_id except attaching a passwordless login created in the same transaction (createLease); no table, column, grant or flag change; old Worker compatible.",
  },
  "supabase/migrations/20261106000000_b008_monthly_rent_operation.sql": {
    addOnly: false,
    reason: "Adds private app.b008 monthly rent occurrence/command tables with RLS, revokes and service-only access; seeds a default-OFF platform setting, no feature-flag seed or existing-table schema changes; writer stays dual-gated OFF.",
  },
  "supabase/migrations/20261106120000_prop06_recipient_channels.sql": {
    addOnly: true,
    reason: "Adds a staff-only, pinned-scope SECURITY DEFINER read reporting a recipient contact's portal kind and channel availability (e-mail, in-app, LINE bound/friend) without addresses or LINE ids; no writes, flag or callers (PROP-06 foundation).",
  },
  "supabase/migrations/20261106040000_b022_owner_title_report_replies.sql": {
    addOnly: true,
    reason: "Adds private append-only owner receipt-title revisions and report replies, authenticated SECURITY DEFINER gateways and two default-OFF settings; no existing-table schema changes or backfill. Title RPC updates only the caller owner contact receipt_title.",
  },
  "supabase/migrations/20261106030000_b014_owner_net_ledger.sql": {
    addOnly: true,
    reason: "Adds private append-only statement versions and mock report delivery events, authenticated SECURITY DEFINER gateways and two default-OFF platform settings; no existing-table schema or function changes.",
  },
  "supabase/migrations/20261106160000_b028_legacy_claim_invoice_fence.sql": {
    addOnly: false,
    reason: "Replaces only the legacy email_log fence trigger function to take a leading invoice FOR KEY SHARE lock on rent-overdue claims (any rollout state), serializing them with the new-owner paths that lock the invoice FOR UPDATE; no table, column, grant, flag or data change; old Worker compatible.",
  },
  "supabase/migrations/20261106020000_b010_payment_result_events.sql": {
    addOnly: true,
    reason: "Adds private lease collector reserve and append-only one-per-payment confirmation audit (CAP-M-35 proxy-owner confirm), nullable source-event dedupe/source metadata, and context-checked SECURITY DEFINER collector/record/audit functions; no table grants, backfill or flag seed; payment_results_v2 stays OFF.",
  },
  "supabase/migrations/20261231235320_visit_time_no_estimate.sql": {
    addOnly: false,
    reason: "VEN-27 / TEN-56-AC3 / MGT-146: five tables may hold a visit time without an estimate version (one CHECK, one unique key, four version-free foreign keys). Replaces two private functions and patches six; owner, grants and settings stay. Function review required. No backfill or flag change.",
  },
  "supabase/migrations/20261231235310_mgt203_late_bill_due.sql": {
    addOnly: false,
    reason: "MGT-203-AC1: one line in each full-bill planner: a bill planned after its payment day is due 7 days after today; the owner reminder orders equal due dates by rent month. Fingerprint-checked patches; same signatures, owners, privileges and search paths. No stored bill changes.",
  },
  "supabase/migrations/20261231235360_mgt198_taipower_payer.sql": {
    addOnly: false,
    reason: "MGT-198 / Ron and CoS 2026-12-22: one private table for who pays each property's Taipower bill with a role-checked reader and writer; three nullable columns on expenses (the bill's days and the later month it counts in); fn_expense_locks checks the month an expense counts in. Function and privilege review required. No backfill or flag change.",
  },
  "supabase/migrations/20261231235460_feature_end_dates.sql": {
    addOnly: false,
    reason: "MGT-172, MGT-176, OWN-38, OPR (CoS 12/22): replaces app.b005_resend_claim, app.m176_enabled, app.b062_enabled and app.owner_payment_reminders_enabled without their fixed 2027-02-01 end date; the switches and each setting's own expires_at still decide. Same signatures, SECURITY DEFINER, search_path, owner and grants; the bodies before are checked by hash. No table, policy, trigger, data or flag change.",
  },
  "supabase/migrations/20261231235371_mgt201_correction_notice.sql": {
    addOnly: false,
    reason: "MGT-201-AC6 (CoS 2026-12-22): the in-app notice of a corrected imported lease. One new append-only table without grants, one nullable column on app.b028_center_events, two widened checks, and five notification-center functions replaced after a hash check of their bodies; each only gains the branch for the new source. Two new definer functions for service_role. No Email or LINE, no data or flag change.",
  },
  "supabase/migrations/20261231235370_mgt201_start_date_hold.sql": {
    addOnly: false,
    reason: "MGT-201 (CoS 2026-12-22): replaces the trigger function app.mgt185a_stamp so a corrected start date of an active imported lease decides again whether its deposit is billed, and adds two definer functions, of which only app.mgt201_lease_facts is executable, by service_role. The body before is checked by hash. No table, data or flag change.",
  },
  "supabase/migrations/20261231235408_plt77_time_state.sql": {
    addOnly: false,
    reason: "PLT-77-AC11 B4a: replaces app.b088_time_state so a cancelled join ends every earlier proposal and agreement, also one without an estimate version. Starts from the body of 20261231235320 (preflight pins it); same signature, owner, grants and search path. Without a join_cancelled row every existing answer is unchanged.",
  },
  "supabase/migrations/20261231235407_plt77_email_taken.sql": {
    addOnly: false,
    reason: "PLT-77-AC4: one new service-only read (whether a record still names the cancelled account's own Email). No table, write, existing function, grant, policy or flag changes.",
  },
  "supabase/migrations/20261231235406_plt77_withdraw_accounts.sql": {
    addOnly: false,
    reason: "PLT-77-AC3: a cancelled join as an owner stops showing the bank accounts that login added; the rows stay. Replaces app.plt77_detach_effects and app.m176_resolve (same signature, owner, grants and settings; preflight pins the replaced body; the only change is that an owner's pick made by a cancelled login stays the current choice when its account is hidden). One new service-only read for the owner's page. No table, constraint, policy or flag changes; without a cancelled join every answer is the same.",
  },
  "supabase/migrations/20261231235405_plt77_page_reads.sql": {
    addOnly: false,
    reason: "PLT-77 B5: three new service-only read functions (the company a removed account may ask; a room QR applicant's record; who answered a repair's current estimate when that join was cancelled since). No table, write, existing function, grant, policy or flag changes.",
  },
  "supabase/migrations/20261231235404_plt77_end_visits.sql": {
    addOnly: false,
    reason: "PLT-77-AC11 B4a: a cancelled join ends the entry permission, times and coming visits on open repairs. Adds the visit reason join_cancelled (two checks replaced, lease_id nullable for that reason only), replaces app.b026_work_guard (same signature, owner, grants and search path; preflight pins the replaced body) and app.plt77_detach_effects, adds one trigger for a reopened repair and two service-only reads. Without a join_cancelled row every existing answer is unchanged.",
  },
  "supabase/migrations/20261231235403_plt77_cancel_begin.sql": {
    addOnly: false,
    reason: "PLT-77 B4: one new service-only function that admits a live administrator, takes the locks of the whole cancellation in signing order and returns the open signings to void. No existing function, table, grant, policy or flag changes.",
  },
  "supabase/migrations/20261231235402_plt77_drop_notices.sql": {
    addOnly: false,
    reason: "PLT-77 B3: replaces app.plt77_detach_effects (the empty extension point of B2, same grants) so a cancelled join also ends that contact's LINE link, its helper group link and its waiting notices, codes and half-finished links, in the same transaction. Rows a sender holds are skipped, never waited for. No other existing function, grant, policy or flag changes; nothing runs until an administrator cancels a join.",
  },
  "supabase/migrations/20261231235401_plt77_detach_access.sql": {
    addOnly: false,
    reason: "PLT-77 B2: replaces app.tenant_owns_ticket, public.esign_can_read, app.esign_can_read and app.esign_can_read_version (same signature, owner, grants and search path; preflight pins the replaced bodies) so access follows the contact for a reporter or signer whose join was cancelled, adds four restrictive policies (files, notifications, contact_channels, esign_signers) that only remove the caller's own detached rows, and one service-only detach command for a live administrator, which also writes this record on a repair the login reported without naming a tenant. No caller yet, no backfill or flag change; with no cancellation recorded every rule answers as before.",
  },
  "supabase/migrations/20261231235400_plt77_join_records.sql": {
    addOnly: false,
    reason: "PLT-77 B1: two private tables (who joined which contact, who cancelled it), service-only readers, and triggers on invitations, contacts.user_id and app.unit_bindings that record a join and refuse inviting again while a cancelled join's data is on the contact. Backfills joins that existing rows prove. No existing function, grant, policy or flag changes; with no cancellation recorded the gate never refuses.",
  },
  "supabase/migrations/20261231235470_visit_choice_after_reopen.sql": {
    addOnly: false,
    reason: "VEN-29-AC6 / TEN-56-AC12 / MGT-205-AC8: one private table of reopens written by a trigger on the repair status and filled from recorded reopens, one nullable column with two CHECKs, a foreign key and an index on the tenant's visit answers (the list of reasons keeps join_cancelled and gains reopened), eight private helpers (one follows the renewals of a lease: who still lives there), a staff, a tenant and a vendor read of the reopen that waits, and for the forms two reads and three writes that refuse an answer or a phone agreement from before the latest reopen. Patches nine functions; owner, grants and settings stay. Function and trigger review required. No flag change.",
  },
  "supabase/migrations/20261231235475_staff_records_visit_answer.sql": {
    addOnly: false,
    reason: "MGT-205-AC1 to AC5 and AC8: two new kinds of visit answer with one CHECK, one private table of repairs whose tenant staff named, five private helpers, one staff write (it also says whose repair it is), one tenant write that names the reopen it answers, and four reads. Staff may record the answer only for a tenant who still lives there, and after a reopen only while the tenant has not joined (MGT-205-AC8), checked on the locked contact. Patches app.b088_record_visit and app.b088_time_state; owner, grants and settings stay. Function review required. No flag change, no row changed.",
  },
};

const functions = [
  ["dedupe_live_identity_documents", "()", "no", "migrations and service_role only", ""],
  ["fn_id_access_log_guard", "()", "no", "trigger; ID deletes run as service_role", "pg_catalog, public"],
  ["fn_id_document_allow_log_delete", "()", "no", "trigger on identity_documents delete", ""],
  ["fn_id_number_masked", "()", "no", "trigger; inserts run as service_role", ""],
  ["id_document_keep_days", "()", "no", "called by security-definer id_document_delete_after", ""],
  ["id_number_stored_mask", "(text)", "no", "masking in the request path is application code", ""],
];

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

function hasCommit(sha) {
  try {
    git(["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function livePrivileges() {
  const sql = `SELECT p.proname || '|' || pg_get_function_identity_arguments(p.oid) || '|' ||
       has_function_privilege('public', p.oid, 'execute') || '|' ||
       has_function_privilege('anon', p.oid, 'execute') || '|' ||
       has_function_privilege('authenticated', p.oid, 'execute') || '|' ||
       has_function_privilege('service_role', p.oid, 'execute') || '|' ||
       coalesce((SELECT split_part(cfg, '=', 2) FROM unnest(p.proconfig) cfg WHERE cfg LIKE 'search_path=%'), '')
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public'
   AND p.proname = ANY (ARRAY['dedupe_live_identity_documents','fn_id_access_log_guard','fn_id_document_allow_log_delete','fn_id_number_masked','id_document_keep_days','id_number_stored_mask'])
 ORDER BY 1`;
  try {
    const url = process.env.DATABASE_URL;
    if (!url) return "";
    return execFileSync("psql", ["-X", url, "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

let reasons;
try {
  reasons = migrationNotes(root, added);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });

const intended = [
  "# ID function EXECUTE",
  "",
  "Staging reported anon can execute all six. The revoke is in `20261022180000_tenant_id_check.sql` and `20261022200000_tenant_id_check_upgrade.sql`, the migration that creates the functions.",
  "`fn_id_access_log_guard` is SECURITY DEFINER with `SET search_path = pg_catalog, public`.",
  "authenticated is not needed: no request path calls these as `authenticated`.",
  "",
  "| function | signature | PUBLIC | anon | authenticated | service_role | authenticated needed | proconfig search_path |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ...functions.map(([name, signature, needed, why, searchPath]) => `| ${name} | ${signature} | no | no | no | yes | ${needed} — ${why} | ${searchPath || "(none)"} |`),
  "",
].join("\n");

let liveNote = "Live database check was not run (no local functions, or no database).";
const live = livePrivileges();
if (live) {
  const rows = live.split("\n").filter(Boolean).map((line) => line.split("|"));
  const granted = (value) => value === "t" || value === "true";
  if (rows.length === 6) {
    const open = rows.filter((row) => granted(row[2]) || granted(row[3]) || granted(row[4]) || !granted(row[5]));
    if (open.length > 0) {
      console.error("id function execute grants are still open:");
      console.error(open.map((row) => row.join("|")).join("\n"));
      process.exit(1);
    }
    liveNote = [
      "Live `has_function_privilege` at pack time:",
      "",
      "| function | signature | PUBLIC | anon | authenticated | service_role | proconfig search_path |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...rows.map((row) => `| ${row[0]} | (${row[1]}) | ${granted(row[2]) ? "yes" : "no"} | ${granted(row[3]) ? "yes" : "no"} | ${granted(row[4]) ? "yes" : "no"} | ${granted(row[5]) ? "yes" : "no"} | ${row[6] || "(none)"} |`),
      "",
    ].join("\n");
  }
}
writeFileSync(path.join(outDir, "PERMISSIONS.md"), `${intended}\n${liveNote}\n`);

if (!hasCommit(base)) {
  writeFileSync(
    path.join(outDir, "MANIFEST.md"),
    `# PR migrations\n\nBase commit \`${base}\` is not in this clone, so the file list was not computed.\n\nadd-only: not computed.\n`,
  );
  process.exit(0);
}

const nameStatus = git(["diff", "--name-status", base, "HEAD", "--", "supabase/migrations"]);
const untracked = git(["ls-files", "--others", "--exclude-standard", "--", "supabase/migrations"])
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line.endsWith(".sql"));

const entries = [];
for (const line of nameStatus.split("\n")) {
  if (!line.trim()) continue;
  const parts = line.split("\t");
  const status = parts[0];
  const file = status.startsWith("R") ? parts[2] : parts[1];
  if (!file?.endsWith(".sql")) continue;
  entries.push({ status: status.startsWith("R") ? "R" : status, file });
}
for (const file of untracked) {
  if (!entries.some((entry) => entry.file === file)) entries.push({ status: "A", file });
}
entries.sort((a, b) => a.file.localeCompare(b.file));

const rows = [];
for (const entry of entries) {
  const baseName = path.basename(entry.file);
  if (entry.status !== "D") copyFileSync(path.join(root, entry.file), path.join(outDir, baseName));
  const diff = entry.status === "M" || entry.status === "R"
    ? git(["diff", "--unified=0", base, "HEAD", "--", entry.file]) : "";
  let classification;
  try {
    classification = classifyMigration(entry.status, diff, reasons[entry.file]);
  } catch (error) {
    console.error(`${error.message} for ${entry.file}`);
    if (entry.status === "A") console.error(`Write supabase/migration-notes/${baseName.replace(/\.sql$/, "")}.json with "addOnly" and "reason".`);
    process.exit(1);
  }
  rows.push({
    file: baseName,
    change: entry.status,
    addOnly: classification.addOnly ? "yes" : "no",
    reason: classification.reason,
  });
}

const head = git(["rev-parse", "HEAD"]).trim();
const manifest = [
  "# PR migrations vs main 2bedb895",
  "",
  `Head \`${head}\`. Base \`${base}\`.`,
  "",
  "Add-only means the change only adds columns, defaults, triggers, or functions. A NOT NULL, a new constraint old code would reject, a rewrite of existing rows or functions, or a privilege change is not add-only.",
  "",
  "| file | change | add-only | why |",
  "| --- | --- | --- | --- |",
  ...rows.map((row) => `| ${row.file} | ${row.change} | ${row.addOnly} | ${row.reason} |`),
  "",
  `${rows.length} files. ${rows.filter((row) => row.addOnly === "yes").length} add-only.`,
  "",
].join("\n");
writeFileSync(path.join(outDir, "MANIFEST.md"), manifest);
