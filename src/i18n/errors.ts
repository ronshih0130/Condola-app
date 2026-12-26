import type { T } from "./index";

export const ERRORS: Record<string, string> = {
  "errors.forbidden": "i_forbidden",
  "errors.customRoleNativeCeiling": "i_custom_role_native_ceiling",
  "errors.required": "i_required",
  "errors.ownerFeeMissing": "i_owner_fee_missing",
  "errors.generic": "i_generic",
  // The joining form of a colleague who already has an account sends this key as it is.
  "i_portal_password_wrong": "i_portal_password_wrong",
  "errors.firstBillCustodianMissing": "i_first_bill_custodian_missing",
  "errors.firstBillDepositReversalRefused": "i_first_bill_deposit_reversal_refused",
  "errors.leaseFailed": "i_lease_failed",
  "errors.leaseNetwork": "i_lease_network",
  "errors.wholeUnit": "i_lease_whole_unit",
  "errors.notFound": "i_not_found",
  "errors.capReason": "s_ab3ec53",
  "errors.needRooms": "i_need_rooms",
  "errors.depositCap": "lease_deposit_cap",
  "errors.leasePreviouslySigned": "i_lease_previously_signed",
  "errors.leaseLocked": "lease_terms_locked",
  "errors.leaseSigningOpen": "i_lease_signing_open",
  "errors.leaseSigningOpenAskAdmin": "i_lease_signing_open_ask_admin",
  "errors.staleLease": "lease_terms_stale",
  "errors.taipowerBillChanged": "i_taipower_bill_changed",
  "errors.helperDraftChanged": "i_helper_draft_changed",
  "errors.lineId": "lease_line_invalid",
  "errors.pdf": "lease_pdf_invalid",
  "errors.ledger": "i_ledger",
  "errors.consentRequired": "i_legal_consent_required",
  "errors.alreadySigned": "i_already_signed",
  "errors.noInvoice": "i_no_invoice",
  "errors.amount": "i_amount",
  "errors.depositStep": "i_deposit_half_step",
  "errors.expenseAmount": "i_expense_amount",
  "errors.vendorChoose": "i_vendor_choose",
  "errors.monthClosed": "i_month_locked",
  "errors.monthCloseRetry": "i_month_close_retry",
  "errors.monthClosePending": "i_month_close_pending",
  // Says which month: only 月結 shows it, with `vars`.
  "errors.monthClosedFirst": "i_month_closed_first",
  // MGT-182 (Design 2026-12-23): an unreadable owner report is confirmed before the month is closed.
  "errors.reportsUnread": "i_reports_unread",
  // The preview page the form returns to says which month and links to it, so this general text only shows for a caller without a page.
  "errors.earlierReportMissing": "i_generic",
  "errors.expensePayer": "i_expense_payer",
  "errors.expensePayerApprove": "i_expense_payer_approve",
  "errors.expenseVoid": "i_expense_void_done",
  "errors.expenseLocked": "i_expense_locked",
  "errors.expenseCategoryLocked": "i_expense_category_locked",
  "errors.ownerReplace": "i_owner_replace",
  "errors.expenseState": "i_expense_state",
  "errors.expensePayerChanged": "i_cost_payer_changed", // MGT-218-AC1
  "errors.expenseChanged": "i_expense_changed", // MGT-237-AC1: 「修改支出」 while somebody else changed the figures
  "errors.repairChanged": "i_repair_changed", // 2026-12-24: 「修繕紀錄」 changed by somebody else meanwhile
  // MGT-218: the pages these two return to say them with the amounts, so this general text only shows for a caller without a page.
  "errors.ownerPart": "i_generic",
  "errors.repairCostDiffers": "i_generic",
  "errors.reportRange": "i_report_range",
  "errors.last5": "s_da160ee",
  "errors.csv": "i_csv",
  "errors.occupied": "i_occupied",
  "errors.roomLease": "i_room_lease_exists",
  "errors.paymentState": "i_pay_state",
  // B-117 Round 10 batch 2 Q39 (staff, confirm and reject) and TEN-53-AC8 (tenant); Ron 2026-11-21 ~18:45 PT 「all choose A」.
  "errors.paymentChangedByTenant": "i_pay_changed_by_tenant",
  // MGT-195-AC1: the bills changed while the 確認已繳款 panel was open. The owner page's approved sentence for the same case (OWN-38).
  "errors.paymentPlanChanged": "i_pay_plan_changed",
  // MGT-226-AC7, AC9 (string 9): recording while a report waits, or confirming what may be recorded, where no question can be shown.
  "errors.paymentMaybeRecorded": "i_pay_maybe_recorded",
  "errors.paymentReportWaiting": "i_pay_maybe_recorded",
  // MGT-169-AC2 (Ron 2026-11-29, Round 35 「A 全部核准 (Recommended)」): a 不通過 reason over 500 characters.
  "errors.reasonTooLong": "i_reject_reason_too_long",
  // MGT-169 quiet rejection under payment_results_v2: no approved sentence; the generic text, for a rejection that skips the quiet path (the money page panel does offer 不通過 there).
  "errors.paymentResultsActive": "i_generic",
  "errors.reportConfirmed": "i_report_confirmed",
  "errors.proxyOwnerConfirmRequired": "i_forbidden",
  // P52 approved by Ron 2026-11-15 20:44 PT (PENDING-RON PR-023); #181 proxy key removed by revert.
  "errors.matchState": "i_match_state",
  "errors.currency": "i_currency",
  "errors.amountTooHigh": "i_amount_high",
  "errors.amountOverUnreported": "i_amount_over_unreported", // B-087 TEN-53-AC4 copy (Ron-approved stories, 2026-11-15)
  "errors.email": "i_email",
  "errors.emailTaken": "i_email_taken",
  // MGT-133-AC2a: the form shows the open invitation itself; these are the words of its status.
  "errors.teamInviteOpen": "i_status_invited",
  "errors.ownerSigningOpen": "i_owner_signing_open",
  "errors.ownerSigningOpenAskAdmin": "i_owner_signing_open_ask_admin",
  "errors.tenantSigningOpen": "i_tenant_signing_open",
  "errors.tenantSigningOpenAskAdmin": "i_tenant_signing_open_ask_admin",
  "errors.teamInvitesSoon": "i_team_invites_soon",
  "errors.teamInviteUnavailable": "i_team_invite_unavailable",
  "errors.tenantExists": "i_tenant_exists",
  "errors.phone": "i_phone",
  "errors.meter": "i_meter",
  "errors.utilityMethod": "i_utility_method_skip",
  "errors.leaseEndUnknown": "i_lease_end_unknown",
  "errors.moveOutUnconfirmed": "i_move_out_unconfirmed",
  // B-109b posting blocks (a config spanning units / a whole unit; missing or estimated readings; an archived or
  // missing selected room; 平均分攤 under a revision). No approved
  // sentence yet: the generic text until P52 copy exists; the key itself is the status.
  "errors.sharedMeterUnits": "i_generic",
  "errors.sharedMeterReadings": "i_generic",
  "errors.sharedMeterRooms": "i_generic",
  "errors.sharedMeterMode": "i_generic",
  "errors.utilityState": "i_utility_state",
  "errors.utilityOverlap": "i_utility_overlap",
  "errors.utilityPeriod": "i_utility_period",
  // MGT-198-AC4c: the form shows its own sentence beside the two days.
  "errors.billDaysOrder": "i_date_invalid",
  "errors.billDaysLong": "i_date_invalid",
  "errors.taipowerPayer": "i_taipower_missing",
  // MGT-220-AC1: the form shows its own sentence beside the question. AC2: the registration changed after the 試算 was shown.
  "errors.utilityAgain": "i_required",
  "errors.utilityStale": "i_pay_plan_changed",
  "errors.taipowerAnswered": "i_taipower_answered",
  "errors.taipowerOwnerPays": "i_taipower_owner_pays",
  "errors.taipowerBillExists": "i_taipower_bill_exists",
  "errors.taipowerOldShare": "i_taipower_old_share",
  "errors.taipowerBillFixed": "i_taipower_bill_fixed",
  "errors.billExists": "i_bill_exists",
  "errors.offboardingBillingAndRepairs": "i_offboarding_billing_and_repairs",
  "errors.lastAdmin": "i_last_admin",
  "errors.ownRole": "i_own_role",
  "errors.mismatch": "i_pw_mismatch",
  "errors.weakPassword": "i_pw_weak",
  "errors.authInvalid": "i_auth_invalid",
  "errors.secondStepWait": "i_portal_invite_locked",
  "errors.mfaRequired": "i_mfa_required_err",
  "errors.confirm": "i_confirm_needed",
  "errors.planLimit": "i_plan_limit",
  "errors.seatLimit": "i_seat_limit",
  "errors.photoType": "i_photo_type",
  "errors.photoHeic": "i_photo_heic",
  "errors.repairCancelLocked": "i_repair_cancel_locked",
  "errors.photoSize": "i_photo_size",
  "errors.photoStorage": "i_photo_storage",
  "errors.photoLimit": "i_photo_limit",
  "errors.date": "i_date_invalid",
  "errors.paidFuture": "i_paid_future",
  "errors.idNumber": "i_idv_bad_number",
  "errors.idPhoto": "i_idv_bad_photo",
  "errors.idPhotoType": "i_id_photo_type",
  "errors.idLocked": "i_idv_locked",
  "errors.idNoticeStale": "i_generic",
  "errors.idRetention": "i_idv_retention",
  "errors.idDocRequired": "idv_sign_wait",
  "errors.portalMismatch": "i_portal_link_mismatch",
  "errors.portalTimeout": "i_portal_timeout",
  "errors.portalRenew": "i_portal_renew",
  "errors.joinChanged": "i_join_changed", // PLT-77-AC8
  "errors.joinInviteClosed": "i_join_invite_closed", // PLT-77-AC9
  "errors.joinEmailTakenTenant": "i_join_email_taken_tenant", "errors.joinEmailTakenOwner": "i_join_email_taken_owner", // PLT-77-AC4
  "errors.rateLimited": "i_uli_rate_limited",
};

export function errorText(t: T, key: string | undefined, vars?: Record<string, string>) {
  if (!key) return "";
  const mapped = ERRORS[key];
  if (!mapped) return t("i_generic");
  const text = t(mapped, vars);
  if (!text || text === mapped) return t("i_generic");
  return text;
}
