// The tenant and Today parity tests still pin every byte outside the 12/12 vendor display changes.
const queryEdits = [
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
