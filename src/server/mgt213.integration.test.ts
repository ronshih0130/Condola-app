// MGT-213-AC1/AC2 on a disposable clone: the preview's rows are the rows of the report that is then issued, and an
// already issued report keeps what it stored while its costs get their dates.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { query } from "./db";
import { generateStatement } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { statementDetail, statementPdfSource } from "./queries";
import type * as grouping from "./statement-groups";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const staff: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const ownerSession: Session = { ...staff, userId: randomUUID(), sessionId: randomUUID(), kind: "owner", role: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let owner: string;
const month = "2098-10";
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url;
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [ownerSession.userId, `${ownerSession.userId}@example.invalid`]);
  for (const session of [staff, ownerSession]) await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [session.sessionId, session.userId, randomUUID()]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"billing_previews":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await query(`INSERT INTO platform_settings(key,value) VALUES('billing_previews',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner,user_id) VALUES($1,'Synthetic owner',true,$2)", [ORG_ID, ownerSession.userId]);
  const rule = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp) VALUES($1,'Synthetic rule','management_fee','percent','TWD',1000)", [ORG_ID]);
  await query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, owner, rule]);
  // Two homes: the first with rent, deposit and electricity in one bill, the second with rent only.
  for (const [name, charges] of [["Synthetic A", [["rent", 1200000], ["deposit", 2400000], ["utility", 30000]]], ["Synthetic B", [["rent", 300000]]]] as const) {
    const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, name]);
    await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
    const unit = await insert("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'101')", [ORG_ID, property]);
    const lease = await insert("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor,due_day) VALUES($1,$2,$3,$3,'active','2098-10-01','TWD',1200000,1)", [ORG_ID, property, unit]);
    const invoice = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD','2098-10-05','2098-10-01','open')`, [ORG_ID, property, lease, randomUUID()]);
    // As a move-in bill stores them: the description is the type.
    for (const [index, [type, minor]] of charges.entries()) await query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
      VALUES($1,$2,$3,$4::text::charge_type,$4::text,1,$5::numeric,$5::bigint)`, [ORG_ID, invoice, index + 1, type, minor]);
    const total = charges.reduce((sum, [, minor]) => sum + minor, 0);
    const payment = await insert(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at)
      VALUES($1,$2,$3,'TWD',$4,'2098-10-10','bank_transfer','confirmed','manager_entry',$5,$5,now())`, [ORG_ID, property, lease, total, USERS.admin]);
    await query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor,created_by) VALUES($1,$2,$3,$4,$5)", [ORG_ID, payment, invoice, total, USERS.admin]);
    if (name === "Synthetic A") for (const [description, category, day, minor] of [["Synthetic repair", "repair", "2098-10-20", 200000], [null, "cleaning", "2098-10-05", 50000]] as const) {
      await query(`INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status) VALUES($1,$2,$3,$4,'TWD',$5,$6,'manager_firm','owner','approved')`,
        [ORG_ID, property, category, description, minor, day]);
    }
  }
});
test.after(async () => { try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

const expected = [
  ["租金", ["Synthetic A", null, "1200000"], ["Synthetic B", null, "300000"]],
  ["代收水電及其他費用", ["電費", null, "30000"]],
  ["管理費", ["已確認租金的 10%", null, "150000"]],
  ["代墊", ["清潔", "2098-10-05", "50000"], ["Synthetic repair", "2098-10-20", "200000"]],
];
type Groups = ReturnType<typeof grouping.statementGroups>;
const shown = (groups: Groups) => groups.map(group => [group.heading, ...group.rows.map(row => [row.label, row.date, row.amount])]);

test("MGT-213-AC1/AC2: preview, finished report for staff and owner, and PDF have the same groups; an older report is only shown differently", async () => {
  const preview = await statementPreview(staff, owner, month);
  assert.ok(preview);
  const { statementId: id } = await generateStatement(staff, { ownerContactId: owner, month, previewFingerprint: preview.fingerprint });
  assert.equal((await statementDetail(staff, id))?.lines.find(line => line.description === "Synthetic repair")?.date, "2098-10-20", "the finished report has no date for a cost");
  // Loaded here, so that this file also runs, and fails above, on code from before the change.
  const { statementGroups, statementLines } = await import("./statement-groups");
  assert.deepEqual(shown(statementGroups(statementLines(preview), { calculationPolicy: preview.calculationPolicy, feeKind: preview.rule?.kind, feePercentBp: preview.rule?.percent_bp?.toString() }, "zh-TW")), expected);
  const finished = async (session: Session) => {
    const detail = await statementDetail(session, id), pdf = await statementPdfSource(session, id);
    assert.ok(detail && pdf);
    const groups = shown(statementGroups(detail.lines, detail.statement, "zh-TW"));
    assert.deepEqual(shown(statementGroups(pdf.lines.map(line => ({ ...line, line_type: line.lineType })), pdf.statement, "zh-TW")), groups);
    // Each group adds up to its own line in the sum.
    const { rent, other, fee, expenses } = detail.statement;
    assert.deepEqual(statementGroups(detail.lines, detail.statement, "zh-TW").map(group => group.rows.reduce((sum, row) => sum + BigInt(row.amount), BigInt(0)).toString()), [rent, other, fee, expenses]);
    return groups;
  };
  assert.deepEqual(await finished(staff), expected);
  assert.deepEqual(await finished(ownerSession), expected);

  // A report from before this change stored no date for its costs: it comes from the cost, and nothing stored changes.
  const superuser = async (sql: string) => { await query(`DO $$ BEGIN SET LOCAL session_replication_role=replica; ${sql.replaceAll("$1", `'${id}'`)}; END $$`); };
  const stored = async () => (await query("SELECT to_jsonb(s) AS statement, (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM owner_statement_lines l WHERE l.statement_id=s.id) AS lines FROM owner_statements s WHERE s.id=$1", [id])).rows[0];
  const before = await stored();
  await superuser(`UPDATE app.owner_statement_details SET detail=jsonb_set(detail,'{lines}',(SELECT jsonb_agg(l-'date') FROM jsonb_array_elements(detail->'lines') l)) WHERE statement_id=$1`);
  assert.equal((await query("SELECT count(*)::int AS n FROM app.owner_statement_details d, jsonb_array_elements(d.detail->'lines') l WHERE d.statement_id=$1 AND l ? 'date'", [id])).rows[0].n, 0);
  assert.deepEqual(await finished(staff), expected);
  // The oldest reports have only their plain lines and the fee setting kept with the report.
  await superuser("DELETE FROM app.owner_statement_details WHERE statement_id=$1");
  assert.deepEqual(await finished(ownerSession), expected);
  assert.deepEqual(await stored(), before);
});
