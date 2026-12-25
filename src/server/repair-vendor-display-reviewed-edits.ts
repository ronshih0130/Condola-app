// The tenant and Today parity tests still pin every byte outside the 12/12 vendor display changes.
const queryEdits = [
  // A repair's history shows the company's day, not the day in UTC (CoS 2026-12-25).
  ["(c.created_at AT TIME ZONE coalesce((SELECT o.timezone FROM organizations o WHERE o.id = c.org_id), 'Asia/Taipei'))::text AS at, coalesce(p.display_name", "c.created_at::text AS at, coalesce(p.display_name", 1],
  // MGT-218-AC5: the staff repair page also gets the repair's booked expense. Nobody else does.
  ["import { latePaymentOwnerSql, ownedInMonthSql, reportStartSql } from \"./payment-report-month\";\n", "import { latePaymentOwnerSql, ownedInMonthSql } from \"./payment-report-month\";\n", 1],
  ["const REPAIR_EXPENSE_COLUMNS = `, e.bill_to::text AS expense_payer, e.amount_minor::text AS expense_amount,\n              e.incurred_on::text AS expense_day, e.report_month::text AS expense_month,\n              CASE WHEN e.report_month IS NOT NULL THEN ${reportStartSql(\"e.org_id\", \"e.property_id\", \"e.currency\", \"e.incurred_on\")} END AS expense_start`;\n\n", "", 1],
  ["      /** The booked cost, for staff only: a tenant who owns the home too may read expenses, and their own repair page needs none of it. */\n      expense_payer?: string | null;\n      expense_amount?: string | null;\n      expense_day?: string | null;\n      /** The later month it counts in, and YYYY-MM of the owner's first report when it is dated before that. */\n      expense_month?: string | null;\n      expense_start?: string | null;\n", "", 1],
  ["              e.status::text AS expense_status${session.kind === \"staff\" ? REPAIR_EXPENSE_COLUMNS : \"\"}\n", "              e.status::text AS expense_status\n", 1],
  ['const ASSIGNED_VENDOR_JOIN = "\\n         LEFT JOIN contacts vc ON vc.org_id = t.org_id AND vc.id = t.assigned_vendor_contact_id";\n\n', "", 1],
  ["propertyDetail(session: Session, id: string, brandV3 = false)", "propertyDetail(session: Session, id: string)", 1],
  ["  brandV3 = false,\n", "", 1],
  ["{ roomId: string } | { unitId: string }, brandV3 = false)", "{ roomId: string } | { unitId: string })", 1],
  ['${brandV3 ? "vc.display_name AS vendor_name" : "t.vendor_name"}', "t.vendor_name", 3],
  ['${brandV3 ? ASSIGNED_VENDOR_JOIN : ""}', "", 3],
  ['${brandV3 ? " AND t.org_id = $2" : ""}', "", 1],
  ["brandV3 ? [id, session.orgId] : [id]", "[id]", 1],
  ["ticketDetail(session: Session, ticketId: string, includeAssignedVendor = false)", "ticketDetail(session: Session, ticketId: string)", 1],
  ["      assigned_vendor_name?: string | null;\n", "", 1],
  ['${includeAssignedVendor ? "NULL::text AS vendor_name, vc.display_name AS assigned_vendor_name" : "t.vendor_name"}', "t.vendor_name", 1],
  ['${includeAssignedVendor ? ASSIGNED_VENDOR_JOIN : ""}', "", 1],
] as const;

export function withoutRepairVendorDisplayEdits(file: string, source: string) {
  const edits = file === "src/server/queries.ts" ? queryEdits : file === "src/server/actions.ts" ? [
    ['vendorName: formData.has("vendorName") ? text(formData.get("vendorName")) : undefined,', 'vendorName: text(formData.get("vendorName")),', 1] as const,
    // 2026-12-24: 「修繕紀錄」 also sends what the page showed, so a page left open can't undo newer changes.
    ['import { repairSeen } from "./repair-seen-rules";\n', "", 1] as const,
    ["      seen: repairSeen(formData),\n", "", 1] as const,
    // MGT-218-AC1: 「核對費用」 sends the chosen payer, the owner's part and what the page showed.
    ["    await confirmVendorCost(session, ticketId, text(formData.get(\"jobId\")), {\n      payer: text(formData.get(\"payer\")),\n      ownerPart: text(formData.get(\"ownerPart\")),\n      seenPayer: text(formData.get(\"seenPayer\")),\n      seenCost: text(formData.get(\"seenCost\")),\n    });\n", "    await confirmVendorCost(session, ticketId, text(formData.get(\"jobId\")));\n", 1] as const,
    // MGT-215: after a save the page says what was saved, so the action hands over the time and the draft cost.
    ["    const expense = await saveRepairRecord(session, ticketId, {", "    await saveRepairRecord(session, ticketId, {", 1] as const,
    ['    // A new value each time, so a second save says so again.\n    redirect(`${back}?saved=${Date.now()}${expense ? `&expense=${expense}` : ""}`);\n', "    redirect(back);\n", 1] as const,
  ] : [];
  for (const [current, legacy, count] of edits) {
    if (source.split(current).length !== count + 1) throw new Error(`${file}: expected ${count} instance(s) of ${current}`);
    source = source.replaceAll(current, legacy);
  }
  return source;
}
