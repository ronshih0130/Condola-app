# Flag expiry review — 2026-12-31

Reviewed against app base e81e633d. Each of the 90 cohort renewals preserves the original owner, time of day and all other fields (the three earlier expiries below move to 23:59:59, matching the cohort). March 31 uses the Los Angeles daylight-saving offset (-07:00). The policy requires a unique name, owner, quoted PT timestamp and removal within 14 days of stable GA; it has no maximum renewal horizon. None of the renewed flag records establishes permanent GA or ON everywhere.

## Extended

| Flag | Owner | Evidence of live read (file:line) |
|---|---|---|
| `cotenant_portal_invite` | Ron | `src/server/portal-tenant-gate.ts:8` |
| `plt59_line_join` | Ron | `src/server/line/invite-join.ts:11` |
| `line_unified_entry` | Ron | `supabase/migrations/20261128120000_line_one_liff.sql:41` |
| `ESIGN_LINE_ENABLED` | Ron | `src/server/esign/line-identity.ts:38` |
| `esign_line_identity` | Ron | `supabase/migrations/20261124190000_b001_s3a_line.sql:109` |
| `brand_v3` | Ron | `src/server/brand-v3.ts:47` |
| `ESIGN_V3_MAIL_ENABLED` | Ron | `src/server/esign/mail-v3.ts:24` |
| `ESIGN_ENABLED` | Ron | `src/server/esign/line-identity.ts:38` |
| `IMPORT_ERROR_DETAILS_ENABLED` | Ron | `src/app/m/import/page.tsx:30` |
| `payee_details` | Ron | `supabase/migrations/20261031100202_b003_payee_gateway.sql:152` |
| `deposit_rule_hints` | Ron | `supabase/migrations/20261104120000_b007_deposit_fixes.sql:19` |
| `TENANT_SIGNED_PDF_ENABLED` | Ron | `src/server/tenant-signed-pdf-rules.ts:2` |
| `PAPER_LEASE_VERSIONS_ENABLED` | Ron | `src/server/paper-lease-versions.ts:19` |
| `onboarding_progress` | Ron | `src/server/onboarding-progress.ts:138` |
| `billing_previews` | Ron | `src/server/b169-bills.ts:43` |
| `monthly_rent_posting` | Ron | `src/server/billing-preview-rules.ts:19` |
| `bank_matching` | Ron | `src/server/b3-bank-month.ts:51` |
| `MOVE_OUT_NOTICE_ENABLED` | Ron | `src/server/move-out-notice.ts:31` |
| `move_out_notice` | Ron | `src/server/b3-rental-turns.ts:57` |
| `rent_reminders_v2` | Ron | `src/server/local-rent-reminders.ts:16` |
| `payment_results_v2` | Ron | `src/server/payment-request-status.ts:11` |
| `handover_records` | Ron | `src/server/handover.ts:33` |
| `lease_renewal` | Ron | `src/server/renewal-comparison.ts:13` |
| `notification_center_v2` | Ron | `src/server/payment-center-events.ts:81` |
| `tenant_directory_edit` | Ron | `src/server/tenant-directory.ts:28` |
| `repair_approvals` | Ron | `src/server/vendor-job.ts:74` |
| `INVITE_RESEND_RESULTS` | Ron | `src/server/portal-resend.ts:15` |
| `tenant_thread_create` | Ron | `src/server/tenant-thread.ts:12` |
| `tenant_account_settings` | Ron | `supabase/migrations/20261106140000_b020_tenant_account.sql:47` |
| `owner_receipt_title` | Ron | `src/server/owner-finance-replies.ts:35` |
| `id_sign_gate_v2` | Ron | `src/server/id-sign-gate.ts:11` |
| `owner_report_replies` | Ron | `src/server/owner-finance-replies.ts:59` |
| `owner_net_ledger` | Ron | `supabase/migrations/20261231130000_stmt_v1b_version_details.sql:157` |
| `monthly_report_delivery` | Ron | `src/server/owner-net-ledger.ts:142` |
| `shared_meter` | Ron | `src/server/b109-shared-meter.ts:33` |
| `owner_home_v1` | Ron | `src/server/b062-owner-overview.ts:52` |
| `owner_rules` | Ron | `supabase/migrations/20261128110000_b071_renewal_s1.sql:490` |
| `deposit_settlement` | Ron | `src/server/b011-receipts.ts:46` |
| `owner_transfers` | Ron | `src/server/owner-transfers.ts:19` |
| `record_archive` | Ron | `src/server/record-archive.ts:26` |
| `company_profile_edit` | Ron | `src/server/staff-profile.ts:20` |
| `tenant_payment_history` | Ron | `src/server/tenant-payment-history-rules.ts:16` |
| `partner_pricing_hide` | Ron | `src/server/partner-controls.ts:19; supabase/migrations/20261106180000_b027_partner_controls.sql:71–73` |
| `partner_unit_override` | Ron | `src/server/partner-controls.ts:19; supabase/migrations/20261106180000_b027_partner_controls.sql:71–73` |
| `partner_consent_gate` | Ron | `supabase/migrations/20261106200000_b027_partner_consent_gate.sql:22` |
| `vendor_estimates` | Ron | `src/server/repair-approval.ts:381` |
| `vendor_account` | Ron | `src/server/auth.ts:250` |
| `notification_delivery_v2` | Ron | `supabase/migrations/20261107080000_b028_notification_event_producers.sql:179` |
| `line_platform` | Ron | `supabase/migrations/20261107000000_b033_line_shared_foundation.sql:227` |
| `line_push` | Ron | `supabase/migrations/20261107000000_b033_line_shared_foundation.sql:237` |
| `line_rent_push` | Ron | `supabase/migrations/20261124160000_b120_handoff_notifications.sql:670` |
| `line_tenant_portal` | Ron | `supabase/migrations/20261107050000_b033_line_login_link.sql:57` |
| `line_vendor_portal` | Ron | `supabase/migrations/20261107050000_b033_line_login_link.sql:57` |
| `line_owner_portal` | Ron | `supabase/migrations/20261107050000_b033_line_login_link.sql:57` |
| `line_dispatch_push` | Ron | `src/server/line/dispatch-events.ts:16` |
| `line_repair_push` | Ron | `supabase/migrations/20261124160000_b120_handoff_notifications.sql:686` |
| `vendor_documents` | Ron | `src/server/vendor-document-admission.ts:10` |
| `usage_events` | Ron | `src/server/usage-events.ts:28` |
| `usage_subscriptions` | Ron | `src/server/b030-subscription-rules.ts:14` |
| `custom_roles` | Ron | `src/server/b017-custom-role-policy.ts:108` |
| `notification_events_v2` | Ron | `src/server/notification-event-producers.ts:36` |
| `upload_recovery` | Ron | `supabase/migrations/20261107133000_b031_upload_recovery.sql:70` |
| `vendor_link` | Ron | `src/server/b3-today-repairs.ts:42,57` |
| `pricing_trial` | PE | `src/server/b056-trial-rules.ts:128` |
| `today_home` | PE | `supabase/migrations/20261113220000_b042_today_home_schema.sql:91` |
| `today_dash` | PE | `src/server/b3-overdue-turns.ts:43` |
| `vendor_line_match` | PE | `supabase/migrations/20261115180000_b101_vendor_line_match.sql:45` |
| `vendor_workbench` | PE | `supabase/migrations/20261116100000_b063_vendor_workbench.sql:26` |
| `vendor_job_v3` | PE | `supabase/migrations/20261116160000_b105_vendor_case.sql:35` |
| `vendor_proxy_acceptance` | PE | `supabase/migrations/20261206090000_b119_proxy_acceptance.sql:111` |
| `vendor_docs_v3` | PE | `src/server/gs32-vendor-docs.ts:24` |
| `vendor_activation` | PE | `supabase/migrations/20261116220000_b065_vendor_activation.sql:51` |
| `record_history` | Ron | `src/server/b076-record-history.ts:78` |
| `tenant_overview` | Ron | `src/server/b3-tenant-one.ts:141` |
| `tenant_payment_screenshots` | Ron | `supabase/migrations/20261126130000_b086_payment_report_screenshots.sql:60` |
| `tenant_report_edit` | Ron | `src/server/b117-report-change.ts:23` |
| `maint_unit_assign` | Ron | `src/server/b059-maint-unit-assign.ts:44` |
| `tenant_visit` | Ron | `src/server/b088-visit.ts:26` |
| `tenant_mobile_required` | PE | `src/server/b3-tenants.ts:32` |
| `today_dash_vacant` | PE | `src/server/b3-rental-turns.ts:55` |
| `today_dash_msg_reply` | Ron | `src/server/b3-today-kinds.ts:18,124` |
| `lease_end_invoices` | Ron | `src/server/b124-lease-end.ts:50` |
| `ai_import_grid` | PE | `src/server/b058-import-grid.ts:16,30` |
| `daily_ops_panel` | Ron | `src/server/b057-daily-ops-flags.ts:44` |
| `daily_ops_pay_confirm` | Ron | `src/server/b057-daily-ops-flags.ts:46` |
| `esign_bell` | Ron | `supabase/migrations/20261124100000_b001_s3_bell.sql:45` |
| `paper_contract_v3` | Ron | `src/server/paper-contract-v3.ts:36` |
| `paper_stage_sweep` | Ron | `supabase/migrations/20261124120000_b001_s3b_paper.sql:523` |
| `brand_v3_signup` | Ron | `src/server/signup-admission.ts:9` |
| `handover_schedule` | Ron | `supabase/migrations/20261127190000_mgt131_handover_schedule.sql:35` |

## Removable

| Flag | Owner | Reason | Evidence |
|---|---|---|---|
| `unit_qr_signup` | Ron | Retirement mandated by its record (2026-11-24); QR issuance/scan entry routes absent. Residual library and SQL guards require cleanup with removal. | ops/flags.yaml:109; src/server/unit-qr-signup.ts:116; src/server/signup.ts:252; supabase/migrations/20261107060000_b005_unit_qr_signup.sql:66 |
| `today_dash_msg_reply_parties` | Ron | Doc-only registration; no runtime consumer. | ops/flags.yaml:808–810; exact-key search across source, migrations, scripts, Worker and Wrangler yields no consumer. |

**Totals:** 90 extended + 2 removable = 92 expiring entries. Unclassified: 0.

The removable entries retain their December 31 expiry. Three separate entries also expire before January 2: `pricing_interim` and `unit_line_invite` (December 10), and `tenant_intent` (December 26). They are outside the December 31 cohort and still fail the full registry check. The new test accounts for these explicitly and asserts the exact remaining December 31 failure set.

## Verification

The existing owner_home_v1 registry assertion in src/server/b062-owner-overview.test.tsx was updated to match this approved renewal. Spec-Change: ops/flags.yaml (owner_home_v1 expiry only).

Static inspection only. No typecheck, lint or tests run, per request.

## Earlier expiries renewed in the same PR (CoS 12/19)

These were builder-set dates, not Ron decision deadlines, and expiring a flag that is ON in prod would break a live feature. Only the date moves; owners and activation scope (Ron's 4 internal orgs only) are unchanged.

| Flag | Old expiry | New expiry | Evidence |
|---|---|---|---|
| `unit_line_invite` | 2026-12-10 | 2027-03-31 | ON in prod for the 4 internal orgs since the 11/10 B-040 release (hub BUILD-ORDER:125) |
| `pricing_interim` | 2026-12-10 | 2027-03-31 | Shipped B-045 pricing page (Ron 11/10 「定價 mockup 核准」) |
| `tenant_intent` | 2026-12-26 | 2027-03-31 | Written as "subject to renewal" (hub b089 DESIGN-r3:199) |

Totals: 90 + 3 extended, 2 removable (unchanged).

## Removal candidates resolved (CoS 12/19, option a with conditions)

| Flag | Outcome | Why |
|---|---|---|
| `today_dash_msg_reply_parties` | Removed from `ops/flags.yaml` | Registered doc-only (MGT-121-AC8); no code, SQL or `platform_settings` row reads it. MGT-121-AC2 re-registers it when B-023 owner/vendor threads exist. |
| `unit_qr_signup` | Renewed to 2027-03-31 (fallback b) | Migration 20261107060000 seeds `platform_settings.unit_qr_signup` and `app.b005_unit_qr_enabled` reads it, so `flag-registry.test.ts` requires it to stay registered with `default: false`; removing the read needs a migration. The retired `/signup/unit-qr` page answers 200 with a "QR 已停用" page (not 404/410), so the routes stay. |

No migration; any existing `platform_settings` row is left as is.
