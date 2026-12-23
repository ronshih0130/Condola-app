import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { depositCapSaveAllowed, depositExceedsCap, depositReasonEditorOpen, depositReasonOk, depositWarnFlag, isSignedPdf, leaseTermEnd, leaseTermsEditable, normalizeIdempotencyKey, normalizeLineId, normalizePhone, overlappingLease, signedPdfName } from "./lease-rules";

test("a deposit over two months of rent needs a typed reason", () => {
  assert.equal(depositExceedsCap(2), false);
  assert.equal(depositExceedsCap(2.01), true);
  assert.equal(depositExceedsCap(Number.NaN), false);
  assert.equal(depositReasonOk(2, ""), true);
  assert.equal(depositReasonOk(3, ""), false);
  assert.equal(depositReasonOk(3, "   "), false);
  assert.equal(depositReasonOk(3, "屋主同意兩個月以上押金"), true);
  assert.equal(depositCapSaveAllowed(3, "warn", true), true);
  assert.equal(depositCapSaveAllowed(3, "warn", false), false);
  assert.equal(depositCapSaveAllowed(3, "block", true), false);
  assert.equal(depositCapSaveAllowed(3, "overridden", true), true);
  assert.equal(depositCapSaveAllowed(3, "overridden", false), false);
  assert.equal(depositCapSaveAllowed(3, "pass", true), false);
  assert.equal(depositCapSaveAllowed(3, null, true), false);
  assert.equal(depositCapSaveAllowed(1.5, "warn", false), true);
  assert.equal(leaseTermsEditable({ status: "pending_signature", esign: "sent", signed: false }), true);
  assert.equal(leaseTermsEditable({ status: "active", esign: "fully_signed", signed: true }), false);
  assert.equal(leaseTermsEditable({ status: "pending_signature", esign: "partially_signed", signed: false }), false);
  assert.equal(leaseTermsEditable({ status: "draft", esign: "imported", signed: false }), false);
  assert.equal(leaseTermsEditable({ status: "active", esign: "imported", signed: false }), false);
  assert.equal(depositWarnFlag(3, "warn"), false);
  assert.equal(depositWarnFlag(1.5, "warn"), true);
  assert.equal(depositWarnFlag(2, "pass"), false);
  assert.equal(depositReasonEditorOpen("4", "4.00"), false);
  assert.equal(depositReasonEditorOpen("4", "3"), true);
  assert.equal(depositReasonEditorOpen("2", "4"), false);
  assert.equal(depositReasonEditorOpen("", "3"), false);
});

test("create and edit lease screens ask for a reason with lease_deposit_over", () => {
  const wizard = readFileSync(new URL("../components/lease-wizard.tsx", import.meta.url), "utf8");
  const edit = readFileSync(new URL("../components/lease-terms-form.tsx", import.meta.url), "utf8");
  const page = readFileSync(new URL("../app/m/leases/[id]/page.tsx", import.meta.url), "utf8");
  const route = readFileSync(new URL("../app/api/flows/[action]/route.ts", import.meta.url), "utf8");
  const actions = readFileSync(new URL("./actions.ts", import.meta.url), "utf8");
  const domain = readFileSync(new URL("./domain.ts", import.meta.url), "utf8");
  for (const source of [wizard, edit]) {
    assert.match(source, /lease_deposit_over/);
    assert.match(source, /<textarea/);
    assert.match(source, /data-testid="deposit-reason"/);
    assert.equal(source.includes("房東"), false);
  }
  assert.match(route, /createLease: \(session, body\) => createLease\(session, body as never\)/);
  assert.match(route, /updateLease: \(session, body\) => updateLease\(session, body as never\)/);
  assert.match(actions, /createLeaseFromForm\(session, formData\)/);
  assert.match(actions, /updateLease\(session,/);
  assert.match(actions, /revalidatePath\(`\/m\/leases\/\$\{leaseId\}`\)/);
  assert.match(wizard, /claimFormSubmit\(submitGuard\)/);
  assert.match(wizard, /callSubmitAction\(\s*submitGuard/);
  assert.match(wizard, /errors\.leaseNetwork/);
  assert.match(wizard, /ensureIdempotencyKey\(idempotencyKey\)/);
  assert.match(wizard, /name="idempotencyKey"/);
  assert.match(wizard, /overlappingLease\(room\?\.leases, start, termEnd\)/);
  assert.match(wizard, /data-testid="lease-error"/);
  assert.match(wizard, /role="alert"/);
  assert.match(actions, /leaseHref: `\/m\/leases\/\$\{created\.leaseId\}\?created=1/);
  assert.match(actions, /notice\.set\("utility", "kept"\)/);
  assert.match(actions, /notice\.set\("bill", "kept"\)/);
  const leasePage = readFileSync(new URL("../app/m/leases/[id]/page.tsx", import.meta.url), "utf8");
  assert.match(leasePage, /data-testid="utility-run-kept"/);
  assert.match(leasePage, /data-testid="utility-bill-kept"/);
  assert.match(domain, /\$\{openRunSql\} FOR UPDATE/);
  assert.match(domain, /ON CONFLICT \(meter_id, period_start, period_end\) WHERE status <> 'void' DO NOTHING/);
  assert.match(domain, /utilityKept = true/);
  assert.match(domain, /billKept = Number\(existingBill\.amount\) !== billMinor/);
  assert.match(wizard, /router\.push\(state\.leaseHref!\)/);
  assert.match(wizard, /2_000/);
  assert.match(wizard, /i_lease_creating/);
  assert.match(wizard, /i_lease_created_sent/);
  assert.match(wizard, /data-testid="lease-created-toast"/);
  assert.match(wizard, /i_lease_slow/);
  assert.match(wizard, /setTimeout\(\(\) => setSlowSubmit\(true\), 8000\)/);
  assert.match(wizard, /href="\/m\/leases"/);
  assert.match(wizard, /confirmSpaceFromSnapshot/);
  // Spec-Change: hub 07-brand/brand-3.0-1113/stories.md:1940 — retain all guards, add signing-pair gate.
  assert.match(wizard, /disabled=\{blocked \|\| creating \|\| !submitReady \|\| signingBlocked\}/);
  assert.match(wizard, /key="wizard-next"/);
  assert.match(wizard, /key="submit-lease"/);
  assert.match(wizard, /type="button"/);
  assert.match(wizard, /setTimeout\(\(\) => setSubmitReady\(true\), 600\)/);
  assert.match(wizard, /blockImplicitEnter/);
  assert.match(wizard, /ImplicitSubmitSink/);
  assert.match(wizard, /submitter\.dataset\.testid !== "submit-lease"/);
  assert.match(edit, /callSubmitAction\(\s*guard/);
  assert.match(edit, /errors\.leaseFailed/);
  assert.match(edit, /router\.refresh\(\)/);
  assert.match(edit, /depositPolicyState/);
  assert.ok(edit.includes('const [reason, setReason] = useState("");'));
  assert.ok(edit.includes('const blocked = !policy || policyState === "block" || (showReason && reason.trim() === "");'));
  assert.match(edit, /\{showReason \? \([\s\S]*?<textarea\s[^>]*name="depositReason"[^>]*data-testid="deposit-reason"[^>]*value=\{reason\}[^>]*onChange=\{\(event\) => setReason\(event\.target\.value\)\}/);
  assert.match(wizard, /actionDepositPolicy/);
  assert.match(domain, /idempotency_key/);
  assert.match(domain, /leases_org_idempotency_key_uidx/);
  assert.match(actions, /redirect\(`\/m\/leases\/\$\{leaseId\}\?saved=rent`\)/);
  assert.match(page, /query\.saved === "rent"/);
  assert.match(page, /data-testid="rent-updated"/);
  assert.match(page, /i_rent_updated/);
  assert.match(edit, /disabled=\{blocked \|\| pending\}/);
  assert.match(edit, /pending \? t\("i_portal_working"\)/);
  assert.match(page, /data-testid="summary-deposit"/);
  assert.match(page, /data-testid="deposit-override-reason"/);
  assert.match(page, /key=\{lease\.updated_at\}/);
  assert.match(domain, /export async function createLease/);
  assert.match(domain, /export async function updateLease/);
  assert.match(domain, /savedDepositWarn/);
  assert.match(domain, /rule_key = 'deposit.max_months'/);
  assert.match(domain, /errors\.leaseLocked/);
  assert.match(domain, /errors\.staleLease/);
  assert.match(domain, /async function noteChange/);
  assert.equal(domain.includes("set_config('app.change_reason', $1, true)`, [override.reason ?? \"\"]"), false);
  assert.equal(domain.includes("set_config('app.change_reason', $1, true)`, [\"\"]"), false);
  assert.match(edit, /lease_terms_locked|updatedAt/);
  assert.match(page, /lease_terms_locked/);
  const guard = readFileSync(new URL("../../supabase/migrations/20261023090000_lease_deposit_override_check.sql", import.meta.url), "utf8");
  const earlier = readFileSync(new URL("../../supabase/migrations/20261021140000_basic_leases.sql", import.meta.url), "utf8");
  assert.match(earlier, /CREATE TRIGGER trg_lease_deposit_check/);
  assert.match(earlier, /fn_lease_deposit_check/);
  assert.match(guard, /leases_deposit_over_cap_requires_override/);
  assert.match(guard, /trg_lease_deposit_check/);
  assert.match(guard, /20261021140000_basic_leases/);
});

test("a lease idempotency key is a UUID or absent", () => {
  assert.deepEqual(normalizeIdempotencyKey("  "), { ok: true, value: null });
  assert.deepEqual(normalizeIdempotencyKey(null), { ok: true, value: null });
  assert.deepEqual(normalizeIdempotencyKey("00000000-0000-4000-8000-000000000001"), {
    ok: true,
    value: "00000000-0000-4000-8000-000000000001",
  });
  assert.deepEqual(normalizeIdempotencyKey("00000000-0000-4000-8000-00000000000G"), { ok: false });
  assert.deepEqual(normalizeIdempotencyKey("retry-1"), { ok: false });
});

test("the lease idempotency migration is additive and later than shared staging history", () => {
  const dir = new URL("../../supabase/migrations/", import.meta.url);
  const names = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
  const ours = names.filter((name) => name.includes("lease_idempotency_key"));
  assert.deepEqual(ours, ["20261027130000_lease_idempotency_key.sql"]);
  const stamp = ours[0].slice(0, 14);
  assert.ok(stamp > "20261023180000");
  assert.ok(stamp > "20261026120000");
  const previous = names.filter((name) => name < ours[0]).map((name) => name.slice(0, 14)).sort().at(-1);
  assert.equal(previous, "20261027120000");
  const later = names.filter((name) => name.slice(0, 14) > stamp);
  // Applied names up to 2026-12-22. None may be renamed or removed. Do not add new ones: a new migration needs a file in
  // supabase/migration-notes/, and scripts/write-pr-migrations.mjs stops without it, or when its migration is gone.
  const applied = Object.freeze([
    "20261027140000_id_anon_revoke.sql",
    "20261028120000_id_delete_after_consent.sql",
    "20261028130000_utility_charge_posting.sql",
    "20261028140000_utility_runs_unit_id_default.sql",
    "20261028150000_utility_vacant_expense.sql",
    "20261028160000_utility_run_draft_reuse.sql",
    "20261028180000_utility_owner_lines.sql",
    "20261029130000_id_no_direct_mutate.sql",
    "20261029140000_id_consent_shown_version.sql",
    "20261029150000_id_watermark_copy.sql",
    "20261029160000_lease_close_end_date.sql",
    "20261030100000_lock_public_function_execute.sql",
    "20261030110000_gotrue_confirm_single_use.sql",
    "20261030120000_org_scoped_reversal_audit.sql",
    "20261030130000_default_function_privileges.sql",
    "20261030140500_revoke_app_is_member_execute.sql",
    "20261030150000_revoke_id_photo_lease_close_execute.sql",
    "20261030150200_vendor_repair.sql",
    "20261030150300_repair_owner_visibility.sql",
    "20261030150400_ticket_job_type_reserve.sql",
    "20261030150500_revoke_public_function_execute.sql",
    "20261030150600_consents.sql",
    "20261030150700_vendor_link_sharing_approval.sql",
    "20261030150800_vendor_onboarding_job_types_receipts.sql",
    "20261030150801_vendor_document_service.sql",
    "20261030150802_vendor_job_assignment.sql",
    "20261030150900_esign_core.sql",
    "20261030151100_end_auth_sessions_varchar_fix.sql",
    "20261030151200_id_purge_dry_run_guard.sql",
    "20261030151300_partner_agreement_consents.sql",
    "20261030151301_partner_consent_attestation.sql",
    "20261030151400_tenant_signed_pdf_read.sql",
    "20261030151500_paper_lease_versions.sql",
    "20261030151600_esign_retention_lifecycle.sql",
    "20261031090000_id_delete_after_move_out.sql",
    "20261031100000_payee_details.sql",
    "20261031100100_audit_action_select.sql",
    "20261031100200_tenant_payee_read.sql",
    "20261031100201_b001_esign_internal_helpers.sql",
    "20261031100202_b003_payee_gateway.sql",
    "20261031100203_b002_retention_boundary.sql",
    "20261031100204_b004_paper_delivery_boundary.sql",
    "20261031100205_b007_deposit_rules.sql",
    "20261031100206_b002_legacy_open_moveout.sql",
    "20261031100207_b005_onboarding_progress.sql",
    "20261031100208_b008_billing_previews.sql",
    "20261031100209_b009_bank_match_decisions.sql",
    "20261031100210_b008_first_period_basis.sql",
    "20261031100211_b001_esign_activation.sql",
    "20261031100212_b010_b028_local_events.sql",
    "20261031100213_b001_zero_first_invoice.sql",
    "20261031100214_b011_handover_records.sql",
    "20261031100215_b028_center_foundation.sql",
    "20261031100216_b001_invoices_index_concurrently.sql",
    "20261031100217_b010_b028_source_foundation.sql",
    "20261031100218_b015_tenant_directory_edit.sql",
    "20261031100220_b013_owner_repair_policy.sql",
    "20261031100221_b013_owner_repair_override.sql",
    "20261031100222_b004_reason_no_pii.sql",
    "20261031100223_b004_reason_codes.sql",
    "20261031100224_b004_archived_lease_signed_pdf.sql",
    "20261031100225_b009_decision_reason_codes.sql",
    "20261104120000_b007_deposit_fixes.sql",
    "20261104120100_b002_retention_compat.sql",
    "20261104120200_b005_invitations_audit_mask.sql",
    "20261104120300_b010_flag_first_locks.sql",
    "20261104120400_b009_bank_match_owner.sql",
    "20261105120500_prop09_deposit_settlement.sql",
    "20261105140000_b011_deposit_settlement_writers.sql",
    "20261105160000_prop11_repair_cost_foundation.sql",
    "20261105170000_b013_repair_approval_state.sql",
    "20261105180000_b021_repair_approval_reads.sql",
    "20261105190000_b024_vendor_completion_reason.sql",
    "20261106000000_b008_monthly_rent_operation.sql",
    "20261106010000_b009_bank_match_decisions.sql",
    "20261106020000_b010_payment_result_events.sql",
    "20261106030000_b014_owner_net_ledger.sql",
    "20261106040000_b022_owner_title_report_replies.sql",
    "20261106050000_b025_vendor_document_gate.sql",
    "20261106060000_b001_id_sign_gate_flag.sql",
    "20261106070000_prop05_platform_settings_audit.sql",
    "20261106080000_prop04_consent_records.sql",
    "20261106090000_b005_resend_results.sql",
    "20261106100000_prop07_usage_source_ids.sql",
    "20261106110000_b029_usage_events_flag.sql",
    "20261106120000_prop06_recipient_channels.sql",
    "20261106130000_b019_tenant_thread_create.sql",
    "20261106140000_b020_tenant_account.sql",
    "20261106160000_b028_legacy_claim_invoice_fence.sql",
    "20261106170000_b025_vendor_document_integrity.sql",
    "20261106180000_b027_partner_controls.sql",
    "20261106190000_b026_vendor_estimates.sql",
    "20261106200000_b027_partner_consent_gate.sql",
    "20261106220000_b026_vendor_accounts.sql",
    "20261106230000_b025_legacy_zero_history_seal.sql",
    "20261106231000_b026_closed_job_notification_read.sql",
    "20261106232000_b027_ticket_photo_member_read.sql",
    "20261106232500_b027_ticket_photo_write_narrowing.sql",
    "20261106235000_b028_notification_delivery_claims.sql",
    "20261107000000_b033_line_shared_foundation.sql",
    "20261107020000_b017_custom_role_governance.sql",
    "20261107050000_b033_line_login_link.sql",
    "20261107060000_b005_unit_qr_signup.sql",
    "20261107070000_b030_usage_subscription_state.sql",
    "20261107080000_b028_notification_event_producers.sql",
    "20261107085000_b035_line_vendor_claim.sql",
    "20261107090000_b037_line_rent_pushes.sql",
    "20261107100000_b038_line_repair_pushes.sql",
    "20261107105000_b039_line_dispatch_pushes.sql",
    "20261107120000_b028_repair_context_integrity.sql",
    "20261107133000_b031_upload_recovery.sql",
    "20261107150000_s3_bounded_share_locks.sql",
    "20261107151000_s3_b013_mutator_lock_timeout.sql",
    "20261107160000_s3_contacts_user_id_guard.sql",
    "20261107170000_s3_b026_photo_refs.sql",
    "20261109061000_b010_recipient_payer_check.sql",
    "20261110100000_unit_line_invite.sql",
    "20261110110000_unit_line_invite_seat_cap.sql",
    "20261110120000_unit_invite_display.sql",
    "20261110200000_b003_payee_legacy_write_guard.sql",
    "20261110210000_b003_payee_protected_nickname_only.sql",
    "20261110220000_b002_move_out_notice_admission.sql",
    "20261112010000_b045_pricing_interim.sql",
    "20261112100000_advisor_rls_stop_bleed.sql",
    "20261113100000_c4_free_units_default_5.sql",
    "20261113200000_b056_trial_engine_schema.sql",
    "20261113210000_b056_c0_legacy_classifier.sql",
    "20261113220000_b042_today_home_schema.sql",
    "20261114000000_b056_pr3a_pause_predicate.sql",
    "20261114100000_b042_fix_forward.sql",
    "20261115120000_pr012_drop_staging_only_objects.sql",
    "20261115130000_b013_current_owner_authority.sql",
    "20261115160000_b104_vendor_b013_read_helpers.sql",
    "20261115170000_b3_owner_pending_terminal.sql",
    "20261115170100_b3_staff_repair_turns.sql",
    "20261115170200_b3_vendor_repair_turn.sql",
    "20261115180000_b101_vendor_line_match.sql",
    "20261115190000_pr026_revoke_default_auth_grants.sql",
    "20261115200000_b093_owner_decided.sql",
    "20261116100000_b063_vendor_workbench.sql",
    "20261116120000_pr029_default_privileges.sql",
    "20261116140000_mf3_deposit_topup.sql",
    "20261116150000_lpq21_sequence_grants.sql",
    "20261116160000_b105_vendor_case.sql",
    "20261116170000_b076a_phone_history.sql",
    "20261116180000_b109_shared_meter.sql",
    "20261116190000_b112_vendor_address.sql",
    "20261116210000_b110_case_share.sql",
    "20261116220000_b065_vendor_activation.sql",
    "20261116230000_b109b_shared_meter_bills.sql",
    "20261116240000_b091_owner_rules.sql",
    "20261116250000_b097_vendor_close.sql",
    "20261117100000_b102_room_invites.sql",
    "20261117110000_b092_owner_units.sql",
    "20261117120000_b092_owner_unit.sql",
    "20261118100000_b059_maint_unit_assign.sql",
    "20261118110000_b065_stamp.sql",
    "20261118120000_b123_plan_tier_standard.sql",
    "20261119120000_b010_review1_fix_forward.sql",
    "20261121120000_mgt136_line_relink_event.sql",
    "20261121130000_own35_decided_approvals_off.sql",
    "20261121140000_b064_center_destinations.sql",
    "20261121150000_b088_ten_visit.sql",
    "20261121180000_b066_estimate_versions.sql",
    "20261121190000_b077_today_snooze.sql",
    "20261121200000_b124_lease_end_dunning_stop.sql",
    "20261121210000_b124_s2_bill_stop.sql",
    "20261121230000_b117_payment_status_values.sql",
    "20261121230001_b117_report_edit.sql",
    "20261122100000_b076_record_history.sql",
    "20261123100000_b124_s1_fail_closed_defaults.sql",
    "20261123100001_b124_s2_stop_guard_tx.sql",
    "20261123120000_b095_ven_visit.sql",
    "20261123130000_b001_s1_void_actor.sql",
    "20261123160000_b011_s1a_deposit_settlement.sql",
    "20261123170000_b001_s3_brand_flags.sql",
    "20261123180000_b011_s1b_refund_topup.sql",
    "20261124090000_b005_s2_cotenant_invites.sql",
    "20261124100000_b001_s3_bell.sql",
    "20261124110000_b001_s3a_esign.sql",
    "20261124120000_b001_s3b_paper.sql",
    "20261124130000_b001_s3a_30day.sql",
    "20261124140000_b001_s3b_void.sql",
    "20261124150000_b001_s3_bell_2.sql",
    "20261124160000_b120_handoff_notifications.sql",
    "20261124170000_b001_s3a_mail_copy.sql",
    "20261124180000_b128_repair_category.sql",
    "20261124190000_b001_s3a_line.sql",
    "20261125120000_b011_s1c_settlement_evidence.sql", // Spec-Change: .s1c-ref/DESIGN-r2.md migration inventory
    "20261126130000_b086_payment_report_screenshots.sql", // Spec-Change: .b086-ref/DESIGN-r2.md S4; hub stories TEN-53-AC2 / MGT-156-AC8
    "20261126150000_b011_s1c_lpq69.sql", // Spec-Change: 20-build/specs/B-011.md LPQ-69
    "20261126160000_b129_email_copy_context.sql", // Spec-Change: PLT-57-AC2/4/5 Round 26, hub #110
    "20261127090000_b041_sa1_foundation.sql", // Spec-Change: B-041 S-a1 / PLT-34, .b041-ref/B041-DESIGN-r3.md §8.1
    "20261127100000_b011_mgt110_receipts.sql", // Spec-Change: PR-097(a), MGT-110 core
    "20261127130000_b089_tenant_intent.sql", // Spec-Change: TEN-57 design r3.1
    "20261127180000_b005_s4a_signup.sql", // Spec-Change: S4-DESIGN-r3 + S4A-AMENDMENTS
    "20261127190000_mgt131_handover_schedule.sql", // Spec-Change: MGT-131-AC9 R34-DESIGN-r1 §9 UPDATE
    "20261127200000_b011_receipt_record_stale.sql", // MGT-110-AC11
    "20261127210000_b011_stale_editor.sql", // Spec-Change: MGT-168-AC4 slice 1b
    "20261127220000_b011_r3mo_cancel_and_refund_proof.sql", // Spec-Change: MGT-168-AC5/AC6 slice 2a
    "20261128100000_b011_lpq75_reattach.sql", // Spec-Change: LPQ-75 / MGT-168-AC3, .lpq75-ref/LPQ-75-SPEC.md
    "20261128110000_b071_renewal_s1.sql", // Spec-Change: MGT-130 design r2 + #221
    "20261128120000_line_one_liff.sql", // Spec-Change: hub #225 PLT-34-AC4; one-LIFF design r1.
    "20261129090000_b071_s2_notice_read.sql", // Spec-Change: hub #232 MGT-130 withdrawn notice card (staff read only).
    "20261130090000_b041_sa2_member_status_cleanup.sql", // Spec-Change: B-041 S-a2.1 / PLT-34 MGT-154-AC5, DESIGN-r3 §8.2 r3.1
    "20261130100000_b041_sa2_2_primitives.sql", // Spec-Change: B-041 S-a2.2 / PLT-34, DESIGN-r3 §3/§5/§8.2/§9 (inert primitives)
    "20261130110000_b041_sa2_3_line_writer_locks.sql", // Spec-Change: B-041 S-a2.3 / PLT-34, DESIGN-r3 §3/§8.2 (one provider lock, owner gates)
    "20261130120000_b062_owner_home_v1_flag.sql", // Spec-Change: B-062 OWN-27 / PENDING-RON PR-008 (a): owner_home_v1 OFF flag row
    "20261130130000_mgt169_rejection_row.sql", // Spec-Change: MGT-169-AC3 (hub 2e495c11; Codex r3 / Ron PR-103): the stored row of a 3.0 rejection
    "20261130140000_b041_sa2_4_session_context.sql", // Spec-Change: B-041 S-a2.4 / PLT-34, DESIGN-r3 §5 (read-only context accessors, shadow mode)
    "20261201090000_b041_sa2_5_lineage.sql", // Spec-Change: B-041 S-a2.5 / PLT-34, DESIGN-r3 §3/§4/§10 (method, MFA, flow and session lineage)
    "20261202090000_b135_deposit_custodian.sql", // Spec-Change: hub #293 DECISIONS/BUILD-ORDER B-135 option (c)
    "20261203090000_1124b_320_settlement_dual_authorize.sql", // Spec-Change: 1124b #320, Ron 2026-12-02 「Split by duty」 (terms writers need leases.edit)
    "20261203100000_1124b_326_esign_read_scope.sql", // Spec-Change: approved 1124b #326, narrow existing e-sign metadata privileges
    "20261203110000_1124b_324_cotenant_invite_gate.sql", // Spec-Change: approved 1124b #324 default-OFF co-tenant invite admission
    "20261203120000_b136_independent_rent_channels.sql", // Spec-Change: hub #290 G4 / BUILD-ORDER B-136 independent channel admission
    "20261203130000_b118_auto_slot_agreement.sql", // Spec-Change: approved Round 8 TEN-56-AC8 / VEN-27-AC5 (B118)
    "20261205120000_b135b_custodian_settings.sql", // Spec-Change: approved B-135(b) data layer
    "20261205130000_b135b_receipt_stamp.sql", // Spec-Change: B-135(b) PR 3, MGT-83-AC6 receipt stamp from the setting
    "20261206090000_b119_proxy_acceptance.sql", // Spec-Change: B-119 B1 / MGT-152-AC4-AC6, CoS 12/05 (proxy acceptance, Q-M2)
    "20261207090000_b119_proxy_evidence.sql", // Spec-Change: B-119 B2 / MGT-152-AC4-AC5, CoS 12/05 (optional private screenshot, 操作紀錄)
    "20261208090000_b119_vendor_notice.sql", // Spec-Change: B-119 B4 / MGT-152-AC4, PLT-55-AC1 (vendor notice)
    "20261208100000_b119_vendor_read.sql", // Spec-Change: B-119 B4 / MGT-152-AC4 (vendor page proxy date)
    "20261209090000_j7_report_notice.sql", // Spec-Change: J7 step 5 (OWN-29, MGT-26): owner bell row for a new report version
    "20261210090000_b074_photo_repair.sql", // Spec-Change: B-074 A3, MGT-143-AC3 photo-repair request receipts and flag photo_repair_v1
    "20261211090000_b094_owner_renewal.sql", // Spec-Change: B-094 RO-RENEW R1, OWN-36-AC1…AC3 owner renewal gateways and flag owner_renewal_v1
    "20261212090000_j32_full_bill_plan.sql", // Spec-Change: J3 step 2 S1 / MGT-169-AC6 amended complete bill planner
    "20261212100000_j32_full_bill_issue.sql", // Spec-Change: J3 step 2 S2a / MGT-169-AC6 amended, AC7 complete bill writer
    "20261212110000_j32_electricity_registration.sql", // Spec-Change: J3 step 2 S2b / MGT-169-AC6 amended, Q7 electricity registration
    "20261213090000_plt59_line_join.sql", // Spec-Change: docs/plt59/PR1-design.md, approved PLT-59 AC0/AC7 flag
    "20261214090000_plt59_email_code.sql", // Spec-Change: docs/plt59/PR2-design.md, AC1-AC6 private challenges
    "20261215090000_j32_c_deposit.sql", // Spec-Change: J3.2 C / MGT-169-AC6 and MGT-170-AC6 (renamed from 20261212120000 to sort after main, CoS 12/06)
    "20261215100000_j32_bill_history.sql", // Spec-Change: MGT-136-AC1 bill 看紀錄 (hub #336)
    "20261216090000_mgt170_postlease_electricity.sql", // Spec-Change: MGT-170 / Round 37 (Ron 2026-12-06)
    "20261217090000_mgt172_room_invite.sql", // MGT-172 AC2/AC5 (approved 12/07)
    "20261218090000_plt59_liff_handoff.sql", // Spec-Change: docs/plt59/fix2-handoff.md (renamed from 20261216100000 to sort after main, CoS 12/07)
    "20261219090000_b094_owner_renewal_r2.sql", // Spec-Change: B-094 RO-RENEW R2 / OWN-36-AC1 (Design hub #350); renamed from 20261217090000 to sort after main (12/08)
    "20261220090000_mgt172_room_resend.sql", // MGT-174-AC2 (pre-lease resend)
    "20261221090000_oq116_b009_integrity.sql", // OQ-116 authority before transition; B-009 request-pair CHECK (CoS 12/08 tier 2)
    "20261223090000_b010_f1_panel.sql", // Spec-Change: MGT-120-AC9…AC11 / Round 45 (hub 70bb7a3f); B-010-F1
    "20261226090000_mgt169_reject_v2.sql", // Spec-Change: DECISIONS 2026-12-09 (#507), MGT-169 AC1–AC4 / TEN-53-AC7
    "20261227090000_mgt176_payee_s1.sql", // Spec-Change: approved MGT-176 AC1–AC10 / Round 46
    "20261229090000_b120_f1_bell_center.sql", // Spec-Change: PLT-55-AC5 / Design ruling 2026-12-09 (hub 10-product/workbench-four-party-1112/stories.md OWN-29; PLT-55-AC5)
    "20261229120000_calc1_owner_direct_rent.sql", // Spec-Change: CALC-1b / MGT-60-AC2-AC3 (Design 2026-12-10, CoS tier 2)
    "20261230090000_b062_owner_payments.sql", // Spec-Change: hub c6e07c92 OWN-38 AC1–AC9
    "20261231090000_rm_reopen.sql", // Spec-Change: CoS 2026-12-11 RM-REOPEN bell and expired-link rulings (a) and (b)
    "20261231100000_calc_s1_statement_offsets.sql", // Spec-Change: CALC-S1 / MGT-60-AC2, MGT-62
    "20261231110000_calc_s1_payment_allocations_invoice_idx.sql", // CALC-S1 / #523 prior consumption
    "20261231120000_b3_staff_proxy_decline.sql", // Spec-Change: 20-build/specs/BRAND-3.0-batch3b-repairs-spec.md Q-M2
    "20261231130000_stmt_v1b_version_details.sql", // MGT-27 / OWN-02
    "20261231140000_j32_a1_set_based_full_bill_plan.sql", // MGT-169-AC6 amended / MGT-170
    "20261231170000_privacy_f_consent_retention.sql", // Privacy F: keep consent events after auth-user deletion
    "20261231170100_privacy_f_validate.sql", // Validate the replacement consent FK separately
    "20261231180000_b137_line_recipient.sql", // Spec-Change: B-137 P0 option A (Ron 2.a, hub #383)
    "20261231181000_privacy_j2_payee_audit.sql", // Privacy J2: audit full payee account disclosures
    "20261231181500_privacy_ik_contact_audit.sql", // Privacy I/K: contact-change audit
    "20261231182000_b038_truthful_repair_outcome.sql", // B-038 PR 4A: truthful repair outcome and restricted claim
    "20261231183000_privacy_d_lease_expiry.sql", // Privacy D: contractual lease expiry
    "20261231184000_owner_payment_reminders.sql", // 3A: owner payment-confirmation reminders
    "20261231186000_b136_status_dates.sql", // MGT-181: versioned reminder status dates
    "20261231187000_notify_switch_prefs.sql", // PLT-55 notification preferences
    "20261231188000_notify_switch_gates.sql", // PLT-55 notification switch gates
    "20261231189000_b136_status_suppressed.sql", // Spec-Change: PLT-55-AC11 dated suppression
    "20261231195000_property_address_display_backfill.sql", // Repair missing cached property address lines
    "20261231196000_b120_pending_line.sql", // Gate 4B MED2 scoped LINE discovery
    "20261231197000_notify_switch_channels.sql", // Spec-Change: PLT-55-AC10/12 self channels
    "20261231200000_payment_rejected_line.sql", // TEN-53 / PLT-55 rejected payment LINE result
    "20261231201000_b062_owner_payment_records.sql", // OWN-38-AC7
    "20261231202000_b120_visit_handoff.sql", // PLT-55-AC1: tenant visit question
    "20261231203000_id_photo_consent_audit.sql", // Legal audit F02/F03
    "20261231204000_privacy_id_retention_clock.sql",
    "20261231204500_privacy_e_esign_dispose.sql", // Privacy E: actual tenancy end and evidence disposal
    "20261231205000_f09_id_audit_minimize.sql", // F09 / privacy v2.1 §4.3.5
    "20261231207000_f15_fixed_notification_templates.sql", // F15 privacy notification copy
    "20261231208000_f20_cotenant_privacy.sql", // Spec-Change: F20 (Ron 2026-12-19) own party, signature and payment rows
    "20261231209000_f18_case_share_tighten.sql", // F18: fixed case-share expiry and category-only heading
    "20261231211000_f12_consent_retention.sql", // F12 decision 7A: reduce and expire partner consent evidence
    "20261231211100_f12_consent_retention_validate.sql", // Spec-Change: docs/privacy/f12-consent-retention.md — validate separately
    "20261231212000_applicant_retention_purge.sql", // F01: Ron's applicant retention ruling (12/19)
    "20261231213000_f14_line_event_allowlist.sql", // F14 terminal suppression gateways
    "20261231214000_f21_audited_account_read.sql", // F21: single audited full receiving-account reader
    "20261231215000_f25_id_consent_row.sql", // F25: immutable consent per ID upload
    "20261231216000_owner_payment_reminder_send.sql", // OPR-AC1–AC6 B-137 owner delivery and quota
    "20261231220000_owner_payment_reminder_settle_once.sql", // OPR-AC5 settle a hold without a second stage update
    "20261231225000_pgcrypto_core_hash.sql", // pin-30 stop: core sha256/random in place of public.digest/gen_random_bytes
    "20261231230000_owner_payment_reminder_reported_due.sql", // Spec-Change: docs/owner-payment-reminders/story.md OPR-AC1_REPORT_TIME
    "20261231231000_b042b_room_type_unspecified.sql", // B-042b: room_type unspecified (OQ-B042-08)
    "20261231232000_o_phone_current_owner.sql", // Spec-Change: docs/privacy/o-phone-current-owner.md
    "20261231233000_b074_can_record_money.sql", // MGT-143-AC4 (CoS 12/21): record-money list decision
    "20261231234000_b014_statement_actors.sql", // OWN-38-AC7: statement version operators
    "20261231234500_b3_vendor_direct_decline.sql", // Spec-Change: docs/n2-vendor-decline.md
    "20261231234600_line_entry_expiry.sql", // Spec-Change: PLT-34-AC4, the setting alone ends the shared LINE entry
    "20261231234900_mgt190_cancel_retention.sql", // MGT-190-AC8
    "20261231234930_mgt188_voided_signing_first_period.sql", // MGT-188-AC6
    "20261231234940_plt75_return_seal.sql", // Spec-Change: 20-build/specs/B-033.md:25
    "20261231234960_mgt185a_deposit_hold.sql", // MGT-185a part 1
    "20261231234970_first_open_month.sql", // MGT-198-AC4
    "20261231234990_imported_paper_void.sql", // MGT-158-AC25 on an imported lease
    "20261231235200_helper_group_foundation.sql", // PLT-60-AC5, PLT-65-AC1: LINE group link and urgent items (staging test)
    "20261231235210_helper_repair_drafts.sql", // PLT-60-AC8, PLT-62-AC1, PLT-69: group repair drafts and AI consent (staging test)
    "20261231235220_helper_ai_spend.sql", // PLT-42-AC1: the US$1 cap of the group test
    "20261231235300_electricity_stays.sql", // electricity after a lease's end date (CoS 12/22)
    "20261231235310_mgt203_late_bill_due.sql", // MGT-203-AC1
    "20261231235320_visit_time_no_estimate.sql", // VEN-27 / TEN-56-AC3 / MGT-146 without an estimate
    "20261231235360_mgt198_taipower_payer.sql", // MGT-198
    "20261231235370_mgt201_start_date_hold.sql", // MGT-201, corrected start date holds the deposit
    "20261231235371_mgt201_correction_notice.sql", // MGT-201-AC6
    "20261231235400_plt77_join_records.sql", // PLT-77-AC9: join records and the invite-again gate
    "20261231235401_plt77_detach_access.sql", // PLT-77-AC3: access follows the contact
    "20261231235402_plt77_drop_notices.sql", // PLT-77-AC3: LINE link and waiting notices end with the join
    "20261231235403_plt77_cancel_begin.sql", // PLT-77-AC3/AC8: locks and version check before an open signing ends
    "20261231235404_plt77_end_visits.sql", // PLT-77-AC11: entry permission and visits end with the join
    "20261231235405_plt77_page_reads.sql", // PLT-77-AC5/AC9: what the pages read after a cancelled join
    "20261231235406_plt77_withdraw_accounts.sql", // PLT-77-AC3: a bank account the cancelled owner added is no longer shown
    "20261231235407_plt77_email_taken.sql", // PLT-77-AC4: the record still names the cancelled account's Email
    "20261231235408_plt77_time_state.sql", // PLT-77-AC11: a time agreed before the join was cancelled no longer stands
    "20261231235460_feature_end_dates.sql", // MGT-172, MGT-176, OWN-38, OPR: no fixed end date in the functions (CoS 12/22)
    "20261231235540_helper_group_told.sql", // PLT-60 / PLT-69: the group is told about AI, nobody is asked (Ron 12/22)
    "20261231235550_helper_one_tap.sql", // PLT-78: buttons that name their repair, every linked tenant, newcomers told (Ron 12/22)
    "20261231235575_line_records_90_days.sql", // PLT-78: LINE's event log and danger records go after 90 days (Ron 12/22)
  ]);
  const sql = readFileSync(new URL(ours[0], dir), "utf8");
  assert.deepEqual(applied.filter((name) => !later.includes(name)), []);
  assert.match(sql, /Version 20261027130000/);
  assert.doesNotMatch(sql, /Version 20261027120000/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS idempotency_key text/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS leases_org_idempotency_key_uidx/);
  assert.match(sql, /ON leases \(org_id, idempotency_key\)/);
  assert.match(sql, /WHERE idempotency_key IS NOT NULL/);
  assert.doesNotMatch(sql, /idempotency_key\s+text\s+NOT NULL/);
  assert.doesNotMatch(sql, /SET NOT NULL/);
  assert.doesNotMatch(sql, /ADD CONSTRAINT/);
  assert.doesNotMatch(sql, /CHECK \(/);
  assert.equal(sql.includes("房東"), false);
  assert.equal(sql.includes("房客"), false);
  assert.equal(sql.includes("收款"), false);
  assert.equal(sql.includes("收租"), false);
  assert.equal(sql.includes("即將推出"), false);
  assert.equal(sql.includes("測試模式"), false);
  assert.equal(sql.includes("範例沙盒"), false);
  assert.equal(sql.includes("示範"), false);
});

test("a later term is allowed and an overlapping term names the existing dates", () => {
  const current = { start: "2026-11-01", end: "2027-10-31" };
  assert.equal(leaseTermEnd("2027-11-01", "12"), "2028-10-31");
  assert.equal(overlappingLease([current], "2027-11-01", "2028-10-31"), null);
  assert.deepEqual(overlappingLease([current], "2026-11-01", "2027-10-31"), current);
  assert.deepEqual(overlappingLease([current], "2027-10-31", "2028-10-30"), current);
  assert.equal(overlappingLease([current], "2027-11-01", "2027-10-31"), null);
});

test("a Taiwan mobile becomes +886 and an international number stays", () => {
  assert.equal(normalizePhone("0911222333"), "+886911222333");
  assert.equal(normalizePhone("0911-222-333"), "+886911222333");
  assert.equal(normalizePhone("+886912345678"), "+886912345678");
  assert.equal(normalizePhone("  "), null);
  assert.equal(normalizePhone("0212345678"), null);
  assert.equal(normalizePhone("0912345678", "+886"), "+886912345678");
  assert.equal(normalizePhone("4155552671", "+1"), "+14155552671");
});

test("LINE id is optional and bounded", () => {
  assert.deepEqual(normalizeLineId("  "), { ok: true, value: null });
  assert.deepEqual(normalizeLineId(" Uabc123 "), { ok: true, value: "Uabc123" });
  assert.deepEqual(normalizeLineId("x".repeat(65)), { ok: false });
  assert.deepEqual(normalizeLineId("bad\nid"), { ok: false });
});

test("only a PDF header within the size cap is a signed lease", () => {
  assert.equal(isSignedPdf(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])), true);
  assert.equal(isSignedPdf(new Uint8Array([0x25, 0x50, 0x44, 0x46])), false);
  assert.equal(isSignedPdf(new TextEncoder().encode("%PDF-1.4\n")), true);
  assert.equal(isSignedPdf(new TextEncoder().encode("not a pdf")), false);
  assert.equal(signedPdfName("../signed lease.PDF"), "signed lease.PDF");
  assert.equal(signedPdfName("scan"), "scan.pdf");
});

test("traditional Chinese copy says 屋主", () => {
  const zh = readFileSync(new URL("../i18n/zh-TW.json", import.meta.url), "utf8");
  assert.equal(zh.includes("房東"), false);
  assert.equal(zh.includes("屋主"), true);
});
