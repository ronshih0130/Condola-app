import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { withB078QueriesEdits } from "./b078-cash-candidates";
import { withB124QueriesEdits } from "./b124-reviewed-edits";
import { withB079S0aQueriesEdits } from "./b079-s0a-reviewed-edits";
import { withUx1207QueriesEdits } from "./ux1207-reviewed-edits";
import { withR2RoomOwnerQueriesEdits } from "./r2-room-owner-reviewed-edits";
import { withF20TenantMoney } from "./f20-privacy-expectations";
import { withDepositSettledQueries } from "./mgt157-deposit-reviewed-edits";

/**
 * B-117 (TEN-53-AC8; Codex code r1 SHOULD): a tenant-withdrawn or tenant-replaced report is never offered as a bank match.
 * The legacy /m/bank suggestions reader (listMatches, queries.ts) gains exactly this read-only clause, next to the B-078
 * cash exclusion. Byte-for-byte pins of queries.ts (today-v3, b090 flag-off parity) apply the B-078 edits and then this
 * one, each exactly once, so any other change to queries.ts still fails those pins. Approving such a suggestion was
 * already refused (approveMatch, errors.paymentChangedByTenant); this only stops listing it.
 */
export const B117_QUERIES_EDITS: ReadonlyArray<readonly [string, string]> = [
  [
    "        WHERE s.org_id = $1 AND s.status = 'suggested'\n          AND p.method IS DISTINCT FROM 'cash'\n        ORDER BY s.score DESC, s.created_at DESC`,",
    "        WHERE s.org_id = $1 AND s.status = 'suggested'\n          AND p.method IS DISTINCT FROM 'cash'\n          AND p.status NOT IN ('withdrawn','replaced')\n        ORDER BY s.score DESC, s.created_at DESC`,",
  ],
];

export function withB117QueriesEdits(text: string): string {
  return B117_QUERIES_EDITS.reduce((out, [from, to]) => {
    if (out.split(from).length - 1 !== 1) throw new Error(`B-117 queries.ts edit does not apply exactly once: ${from.trim().slice(0, 60)}`);
    return out.replace(from, to);
  }, text);
}

/** The queries.ts pins' expected text: a baseline plus the B-078 edits, the B-124 S2a edits, the B-117 edit, then the
 * B-079 S0a edit, then UX review 12/07 item (a) (five disjoint sets: listMatches cash, leaseDetail/rentRoll written_off,
 * listMatches withdrawn/replaced, leaseDetail accountant email, property list occupancy). */
// Spec-Change: Design 2026-12-10 R1-STMT :149/:150/:209
// CALC-1b: only the two issued-statement readers project the persisted informational amount.
// Preserve the full-file byte pin (including all tenant readers) outside these exact additions.
function withCalc1bStatementQueriesEdits(text: string): string {
  const edits = [
    ['      rent: string;\n      other: string;', '      rent: string;\n      directRent: string | null;\n      other: string;'],
    ['s.rent_received_minor::text AS rent,\n              s.other_income_minor', 's.rent_received_minor::text AS rent,\n              s.direct_rent_minor::text AS "directRent",\n              s.other_income_minor'],
    // CALC-S1: retain property/lock links, suppress zero-applied expense detail only.
    ["WHERE statement_id = $1", "WHERE statement_id = $1 AND org_id = $2 AND (line_type <> 'expense' OR amount_minor <> 0)"],
    ["      [id],", "      [id, session.orgId],"],
    // CALC-S3: both readers project only the policy, never the full fee rule.
    ["      directRent: string | null;", "      directRent: string | null;\n      calculationPolicy: string | null;"],
    ['s.direct_rent_minor::text AS "directRent",', 's.direct_rent_minor::text AS "directRent",\n              s.fee_rule_snapshot->>\'calculation_policy\' AS "calculationPolicy",'],
  ] as const;
  for (const name of ["statementDetail", "statementPdfSource"]) {
    const marker = `export async function ${name}(`;
    if (text.split(marker).length !== 2) throw new Error(`CALC-1b missing or duplicate ${name}`);
    const start = text.indexOf(marker);
    const end = text.indexOf("\n}", start);
    if (end < 0) throw new Error(`CALC-1b missing end of ${name}`);
    const before = text.slice(start, end);
    const after = edits.reduce<string>((out, [from, to]) => {
      if (out.split(from).length !== 2) throw new Error(`CALC-1b ${name} edit must apply exactly once`);
      return out.replace(from, to);
    }, before);
    text = text.slice(0, start) + after + text.slice(end);
  }
  return text;
}
/**
 * B-117 (PR-061 a): the legacy readers show a tenant-withdrawn / tenant-replaced report truthfully, with the approved
 * neutral labels (已撤回／已修改), whatever the flag. Their byte-for-byte pins (b090-flag-off-sql-parity) apply exactly
 * these edits, each once: the flag-OFF tenant history component's status label map, and ui.tsx statusKey (legacy staff
 * payments list). Nothing else in either file may change.
 */
const once = (label: string, edits: ReadonlyArray<readonly [string, string]>) => (text: string) => edits.reduce((out, [from, to]) => {
  if (out.split(from).length - 1 !== 1) throw new Error(`B-117 ${label} edit does not apply exactly once: ${from.trim().slice(0, 60)}`);
  return out.replace(from, to);
}, text);
// Spec-Change: docs/privacy/f21-account-read.md. Only these unused manager
// shell and firm projections are removed. Keep all tenant SQL byte-pinned.
const withF21FirmEdits = once("F21 firm metadata", [
  ["bankName: \"\", last5: \"\", ", ""],
  ["      const bank = session.customRole && !can(session, \"bank.reconcile\") ? null : await maybe<{ bank_name: string; account_last5: string }>(\n        client,\n        `SELECT bank_name, account_last5 FROM bank_accounts\n          WHERE org_id = $1 AND archived_at IS NULL AND show_to_tenants ORDER BY created_at LIMIT 1`,\n        [session.orgId],\n      );\n", ""],
  ["          bankName: bank?.bank_name ?? \"\",\n          last5: bank?.account_last5 ?? \"\",\n", ""],
  ["    const bank = await maybe<{ bank_name: string; account_last5: string }>(\n      client,\n      `SELECT bank_name, account_last5 FROM bank_accounts\n        WHERE org_id = $1 AND archived_at IS NULL AND show_to_tenants ORDER BY created_at LIMIT 1`,\n      [session.orgId],\n    );\n", ""],
  ["bankName: bank?.bank_name ?? \"\", last5: bank?.account_last5 ?? \"\", ", ""],
]);

// #557 M2: keep the full queries.ts parity checks, allowing only the staff owner lookup and its import.
const withR41OwnerEdits = once("R41 propertyDetail", [
  ['import { propertyOccupancySql } from "./property-occupancy";',
   'import { CURRENT_PRIMARY_OWNER_SQL, propertyOccupancySql } from "./property-occupancy";'],
  ["         FROM property_owners po JOIN contacts c ON c.id = po.owner_contact_id\n        WHERE po.property_id = $1 AND po.is_primary LIMIT 1`,\n      [id],",
   "         FROM property_owners po JOIN contacts c ON c.org_id = po.org_id AND c.id = po.owner_contact_id\n        WHERE po.property_id = $1 AND po.org_id = $2 AND ${CURRENT_PRIMARY_OWNER_SQL}\n        ORDER BY po.id LIMIT 1`,\n      [id, session.orgId],"],
]);

// Spec-Change: MGT-207-AC4. The conversation list moved to conversations.ts, ordered by the latest message. Exactly this reader is gone.
function withMgt207Edits(text: string) {
  const start = text.indexOf("export async function listThreads"), end = text.indexOf("export async function threadMessages", start);
  if (start < 0 || end < 0 || createHash("sha256").update(text.slice(start, end)).digest("hex") !== "ae23a4e86ebf7f9c66b804e837b27bba5e4bbb0f0112080619632a648243f175") throw new Error("MGT-207 queries.ts edit does not apply");
  return text.slice(0, start) + text.slice(end);
}
// Spec-Change: MGT-200 — the import for the roster line above.
const withLatePaymentImport = once("MGT-200 import", [
  ['import { requireOrgScope } from "./org-guard";\n', 'import { requireOrgScope } from "./org-guard";\nimport { latePaymentOwnerSql, ownedInMonthSql } from "./payment-report-month";\n'],
]);

// Spec-Change: Design 2026-12-24 — 首頁 says for 7 days that a repair is finished, so the tenant's own repairs come with that day.
const withFinishedRepairs = once("tenantRepairs completed_on", [
  ["status: string; category: string; created_at: string }>(\n      client,\n", "status: string; category: string; created_at: string; completed_on: string | null }>(\n      client,\n"],
  ["t.status::text, t.category::text,\n              t.created_at::text\n", "t.status::text, t.category::text,\n              t.created_at::text, t.completed_on::text\n"],
]);

// Spec-Change: 「出租 x／y」 no longer counts a tenant whose move-out day has passed. Only the two counts of dashboard() and the import change.
const withRentedTodayEdits = once("rented today", [
  ['import { CURRENT_PRIMARY_OWNER_SQL, propertyOccupancySql }', 'import { CURRENT_PRIMARY_OWNER_SQL, propertyOccupancySql, RENTED_LEASE_SQL }'],
  ...["by_room", "whole_unit"].map((mode): [string, string] => [
    `WHERE l.org_id = $1 AND l.status IN ('pending_signature','active') AND u.rental_mode = '${mode}'`, `WHERE l.org_id = $1 AND \${RENTED_LEASE_SQL} AND u.rental_mode = '${mode}'`]),
]);

// Spec-Change: 今天's old reader has a fixed order for leases with the same home and room, as today-page-load.ts has: by id. Nothing else changes.
const withRentRollOrder = once("rent roll order", [["        ORDER BY p.name, space_label`,", "        ORDER BY p.name, space_label, l.id`,"]]);

// Spec-Change: the property and room pages ask for the rents of their own home. Without a home the statement and its values are the same as before.
const withRentRollHome = once("rent roll of one home", [
  ["export async function rentRoll(session: Session) {", "export async function rentRoll(session: Session, propertyId?: string) {"],
  ["        WHERE p.org_id = $1 AND p.archived_at IS NULL\n          AND (u.rental_mode = 'whole_unit' OR r.id IS NOT NULL OR NOT EXISTS (",
   "        WHERE p.org_id = $1 AND p.archived_at IS NULL${propertyId ? \" AND p.id = $2::uuid\" : \"\"}\n          AND (u.rental_mode = 'whole_unit' OR r.id IS NOT NULL OR NOT EXISTS ("],
  ["        ORDER BY p.name, space_label, l.id`,\n      [session.orgId],", "        ORDER BY p.name, space_label, l.id`,\n      propertyId ? [session.orgId, propertyId] : [session.orgId],"],
]);

// Spec-Change: MGT-202-AC5b — the list of rooms for a new lease gives a recorded move-out day as the last day, with the tenant's name. Only vacantRooms() changes.
const withRoomFreeAfterMoveOut = once("room free after move-out", [
  [
    "export type RoomLeaseSpan = { start: string; end: string };\n",
    "/** end: the recorded move-out day once there is one (leaves, with the tenant's name), else the end date; a lease without an end has its first day. */\nexport type RoomLeaseSpan = { start: string; end: string; leaves?: true; tenant?: string };\n",
  ],
  [
    "          start_date: string;\n          end_date: string;\n        }>(\n          client,\n          `SELECT l.id::text, l.unit_id::text, l.target_room_id::text, l.target_unit_id::text,",
    "          start_date: string;\n          end_date: string;\n          leaves: boolean;\n          tenant: string | null;\n        }>(\n          client,\n          `SELECT l.id::text, l.unit_id::text, l.target_room_id::text, l.target_unit_id::text,",
  ],
  [
    "                  l.start_date::text AS start_date, coalesce(l.end_date, l.start_date)::text AS end_date\n",
    "                  l.start_date::text AS start_date,\n                  CASE WHEN l.moved_out_on IS NULL THEN coalesce(l.end_date, l.start_date) ELSE greatest(l.start_date, l.moved_out_on) END::text AS end_date,\n                  l.moved_out_on IS NOT NULL AS leaves,\n                  CASE WHEN l.moved_out_on IS NOT NULL THEN (SELECT c.display_name FROM lease_parties lp JOIN contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id\n                    WHERE lp.org_id = l.org_id AND lp.lease_id = l.id AND lp.role = 'primary' ORDER BY lp.created_at, lp.id LIMIT 1) END AS tenant\n",
  ],
  [
    ".map((lease) => ({ start: lease.start_date, end: lease.end_date })),",
    ".map((lease) => ({ start: lease.start_date, end: lease.end_date, ...(lease.leaves ? { leaves: true as const, ...(lease.tenant ? { tenant: lease.tenant } : {}) } : {}) })),",
  ],
]);

// Spec-Change: each reader asks for the right it names (admitCustomRead). The lease list of the repairs page and the
// lease page's messages stay as they were (`shared`). The 2.0 menu's payment count goes to staff who record payments. Nothing else changes.
const withReadersAsk = once("readers ask for their right", [
  ["/** Layouts and pages render concurrently; every reader owns its admission. */\nasync function admitCustomRead(session: Session, key: PermKey) {\n  if (session.kind !== \"staff\") return;\n  if (session.customRole || customRolesAdmitted(session.orgId)) {\n    const current = customRolesAdmitted(session.orgId) ? await resolveCustomRoleSession(session) : session;\n    if (current.customRole) assertPerm(current, key);\n  }\n}\n",
   "/** Layouts and pages render concurrently; every reader owns its admission.\n * `shared`: a page that is also for staff without this right uses the reader. Repairs are for every staff role to read. */\nasync function admitCustomRead(session: Session, key: PermKey, shared = false) {\n  if (session.kind !== \"staff\") return;\n  if (session.customRole || customRolesAdmitted(session.orgId)) {\n    const current = customRolesAdmitted(session.orgId) ? await resolveCustomRoleSession(session) : session;\n    if (current.customRole) return assertPerm(current, key);\n  }\n  if (!shared && key !== \"tickets.update\") assertPerm(session, key);\n}\n"],
  ["export async function listLeases(session: Session) {\n  session = await guardEffectiveSession(session, \"props.view\");\n  await admitCustomRead(session, \"props.view\");\n",
   "export async function listLeases(session: Session) {\n  session = await guardEffectiveSession(session, \"props.view\");\n  await admitCustomRead(session, \"props.view\", true);\n"],
  ["export async function threadMessages(session: Session, threadId: string) {\n  session = await guardEffectiveSession(session, \"messages.send\");\n  await admitCustomRead(session, \"messages.send\");\n",
   "export async function threadMessages(session: Session, threadId: string) {\n  session = await guardEffectiveSession(session, \"messages.send\");\n  await admitCustomRead(session, \"messages.send\", true);\n"],
  ["badge: { pending: Number(countsRow?.pending ?? 0), tickets: Number(countsRow?.tickets ?? 0) },",
   "badge: { pending: can(session, \"pay.record\") ? Number(countsRow?.pending ?? 0) : 0, tickets: Number(countsRow?.tickets ?? 0) },"],
]);

// Spec-Change: MGT-241-AC8 — 編輯物件 also reads the different prices per kWh of the property's homes and rooms. Only propertyEditor() changes.
const withRoomRates = once("prices of the rooms", [
  ["      rate_minor: string | null;\n      bill_minor: string | null;\n", "      rate_minor: string | null;\n      rates: number[] | null;\n      kept: number[] | null;\n      bill_minor: string | null;\n"],
  // The import, and a bill that a registration made up itself is not shown as 台電帳單金額.
  ["import { requireOrgScope } from \"./org-guard\";\n", "import { REAL_BILL_SQL } from \"./property-electricity\";\nimport { requireOrgScope } from \"./org-guard\";\n"],
  ["             FROM utility_bills\n            WHERE meter_id = m.id\n", "             FROM utility_bills b\n            WHERE meter_id = m.id AND ${REAL_BILL_SQL}\n"],
  ["              m.rate_minor_per_unit::text AS rate_minor,\n",
   "              m.rate_minor_per_unit::text AS rate_minor,\n              (SELECT jsonb_agg(DISTINCT coalesce(r.rate_per_kwh, u.rate_per_kwh, 0)::float8) FROM units u\n                 LEFT JOIN rooms r ON r.unit_id = u.id AND r.archived_at IS NULL AND u.rental_mode = 'by_room'\n                WHERE u.property_id = p.id AND u.org_id = p.org_id AND u.archived_at IS NULL AND (u.rental_mode = 'whole_unit' OR r.id IS NOT NULL)\n                  AND coalesce(r.electricity_method, u.electricity_method) IN ('submeter', 'by_reading')) AS rates,\n              (SELECT jsonb_agg(DISTINCT coalesce(r.rate_per_kwh, u.rate_per_kwh, 0)::float8) FROM units u\n                 LEFT JOIN rooms r ON r.unit_id = u.id AND r.archived_at IS NULL AND u.rental_mode = 'by_room'\n                WHERE u.property_id = p.id AND u.org_id = p.org_id AND u.archived_at IS NULL AND (u.rental_mode = 'whole_unit' OR r.id IS NOT NULL)) AS kept,\n"],
]);
// Spec-Change: OWN-33 (Ron 2026-12-26) — the owner's list shows the number of a tenant who lives there today only.
const withPhoneOfToday = once("tenant phone of today", [
  ["import { CURRENT_PRIMARY_OWNER_SQL, propertyOccupancySql, RENTED_LEASE_SQL } from \"./property-occupancy\";", "import { CURRENT_PRIMARY_OWNER_SQL, propertyOccupancySql, RENTED_LEASE_SQL, TENANT_LIVES_THERE_SQL } from \"./property-occupancy\";"],
  ["export async function ownerHome(session: Session) {\n", "/** Only the number of a tenant who lives there today: not of one who has left or hasn't moved in, and not of a guarantor. */\nconst PHONE_SHOWN_SQL = `(phone_visible AND tenant_role<>'guarantor' AND EXISTS (SELECT 1 FROM leases l WHERE l.id=owner_lease_tenants.lease_id AND ${TENANT_LIVES_THERE_SQL}))`;\n\nexport async function ownerHome(session: Session) {\n"],
  ["      `SELECT lease_id::text, property_name, unit_label, room_label, tenant_name, tenant_phone,\n              phone_visible, currency,", "      `SELECT lease_id::text, property_name, unit_label, room_label, tenant_name, CASE WHEN ${PHONE_SHOWN_SQL} THEN tenant_phone END AS tenant_phone,\n              ${PHONE_SHOWN_SQL} AS phone_visible, currency,"],
]);
// Spec-Change: with the payment account settings the lease form names the bank of the account that the lease's bills show, or none.
// Without them it reads what it read before. Only leasePdfSource() changes.
const withLeaseFormAccount = once("account of the lease form", [
  ["              (\n                SELECT b.bank_name\n                  FROM bank_accounts b\n",
   "              -- With the payment account settings: the account of this lease's bills, the one chosen for it, else the company's own, or none.\n              CASE WHEN EXISTS (\n                SELECT 1 FROM organizations o JOIN platform_settings f ON f.key = 'payee_details'\n                 WHERE o.id = l.org_id AND o.feature_flags->'payee_details' = 'true'::jsonb\n                   AND f.value->'enabled' = 'true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids') = 'array'\n                   AND f.value->'allowed_org_ids' ? l.org_id::text\n              ) THEN (\n                SELECT b.bank_name\n                  FROM bank_accounts b\n                 WHERE b.org_id = l.org_id\n                   AND b.id = coalesce(l.payee_bank_account_id, (\n                     SELECT d.id FROM bank_accounts d\n                      WHERE d.org_id = l.org_id AND d.is_default_payee AND d.owner_contact_id IS NULL\n                        AND d.archived_at IS NULL AND d.show_to_tenants\n                   ))\n                   AND b.archived_at IS NULL\n                   AND b.show_to_tenants\n                   AND b.holder_name IS NOT NULL\n                   AND b.currency = l.currency\n                   AND (b.property_id = l.property_id OR b.property_id IS NULL)\n              ) ELSE (\n                SELECT b.bank_name\n                  FROM bank_accounts b\n"],
  ["                 ORDER BY (b.property_id = l.property_id) DESC, b.created_at\n                 LIMIT 1\n              ) AS \"bankName\",", "                 ORDER BY (b.property_id = l.property_id) DESC, b.created_at\n                 LIMIT 1\n              ) END AS \"bankName\","],
]);

export const withQueriesEdits = (baseline: string) => [
  withB078QueriesEdits, withB124QueriesEdits, withB117QueriesEdits, withB079S0aQueriesEdits,
  withUx1207QueriesEdits, withCalc1bStatementQueriesEdits, withStatementVersionEdits,
  withR2RoomOwnerQueriesEdits, withF20TenantMoney, withF21FirmEdits, withR41OwnerEdits, withLatePaymentImport, withMgt207Edits, withRentedTodayEdits, withFinishedRepairs, withRentRollOrder, withRentRollHome, withRoomFreeAfterMoveOut, withReadersAsk, withDepositSettledQueries, withRoomRates, withPhoneOfToday, withLeaseFormAccount,
].reduce((text, apply) => apply(text), baseline);

export const B117_TENANT_HISTORY_EDITS: ReadonlyArray<readonly [string, string]> = [[
  "({ submitted: t.submitted, confirmed: t.confirmed, rejected: t.rejected, reversed: t.reversed })[report.status]",
  "({ submitted: t.submitted, confirmed: t.confirmed, rejected: t.rejected, reversed: t.reversed, withdrawn: t.withdrawn, replaced: t.replaced } as Record<string, string>)[report.status]",
]];
export const withB117TenantHistoryEdits = once("tenant-payment-history.tsx", B117_TENANT_HISTORY_EDITS);
export const B117_UI_EDITS: ReadonlyArray<readonly [string, string]> = [[
  '    rejected: "i_pay_rejected",\n',
  '    rejected: "i_pay_rejected",\n    withdrawn: "i_pay_withdrawn",\n    replaced: "i_pay_replaced",\n    reversed: "i_pay_reversed",\n',
]];
export const withB117UiEdits = once("ui.tsx", B117_UI_EDITS);
// Spec-Change: STMT-V1b / screens.md R1-STMT-ONE. Keep the full-file
// parity test. Both sides of each statement-only replacement are pinned.
// Spec-Change: MGT-197 — the roster names the fee rule in force on the month's last day (feeRuleInForceSql), like the report itself, in the report's currency.
// Spec-Change: MGT-200 — the roster also lists the former owner a late payment counts for (latePaymentOwnerSql).
// Spec-Change: MGT-200-AC7 — the roster asks app.owned_in_month, the function the rule of the first report asks too; the same owners as before.
// Spec-Change: MGT-213-AC1 — the PDF source passes on the date of a cost; only a Brand 3.0 PDF shows it.
// Spec-Change: MGT-198-AC8h — the PDF source passes on every field of a line, so the PDF has the correction's sentence like the page. The rest is the same.
// R3 / D8: only the roster and detail/property blocks gain per-row refusal.
function withStatementVersionEdits(text: string) {
  const current = readFileSync("src/server/queries.ts", "utf8");
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  for (const [start, end, before, after] of [
    ["import { ownerPropertyScope", "import { effectiveReadOptions", "61f3b1630ddb8229fd5368be80ded85ebdf046927d1237e65d8c4d5ea302cde5", "d522d43b53f97152997c48e74e4196a8c62de8c84f1a852253e7560618d77208"],
    ["export async function listStatements", "export async function rentRoll", "7b2c0204bebc4fd78dcb55a145b6ec3f5bbfb2d6a863ce1f61c3994fa363246b", "b733e54a0275044c19c82680f6ed5a6035847746e185d0561b8342e380dd72f5"],
    ["export async function statementDetail", "export async function listTicketProperties", "58af93c30a099a5522f12f88c594e6a71fa2c65dc83e498cb36c7d89c6034653", "e64321b28c1356c6c21d02a3bd4efa8b1540ef8a9be2d7ad6275414d14f26097"],
    ["export async function statementPdfSource", "export async function counts", "5c7ea7c2f4ddc9b31994f94e3d62a771bbac43c2d8280c7f14856a3b210b5fc5", "a207d0218e8aeecd8cceaba225f24e5c52c9f1c7e7b6d141b5f15316ecb08812"],
  ]) {
    const block = (s: string) => s.slice(s.indexOf(start), s.indexOf(end, s.indexOf(start)));
    if (hash(block(text)) !== before || hash(block(current)) !== after) throw new Error("Unreviewed statement edit at " + start);
    text = text.replace(block(text), () => block(current));
  }
  return text;
}
