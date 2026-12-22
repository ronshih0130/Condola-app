import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { makeT } from "../../../../i18n";
import { errorText } from "../../../../i18n/errors";
import { signingFailure } from "../../../../server/esign/failure-v3";
import { checkSigningTerms, SIGNING_TERMS_SQL } from "../../../../server/esign/lease-terms";
import { MGT180_LEASE_SQL, MGT180_TENANTS_SQL, readMgt180Lease, type Mgt180Lease } from "../../../../server/mgt180-lease-page";
import type { Session } from "../../../../server/types";
import { mgt180TermsEdit } from "./mgt180-rules";
import { Mgt180TermsCard } from "./mgt180-view";
import { refusalSentence } from "./esign-model";
import { SigningSendForm } from "./esign-views";

const read = (file: string) => readFileSync(file, "utf8");
const page = read("src/components/v3/m/leases/mgt180-page.tsx");
const stale = "狀態已變更，請重新整理。";
const orgId = randomUUID(), id = randomUUID(), preparedTerms = "a".repeat(64);
const pending = { id, status: "pending_signature", esign: "sent", signed: false, archiveState: "active", updatedAt: "2030-01-01",
  currency: "TWD", rentMinor: "1600000", depositMinor: "3200000" } as Mgt180Lease;

async function summary(over: Partial<Mgt180Lease>, role: Session["role"] = "admin", locked = false, open = false) {
  const session = { userId: randomUUID(), sessionId: randomUUID(), orgId, liveOrgId: orgId, role, environment: "live", kind: "staff" } as Session;
  const query = async (sql: string, args: string[]) => {
    if (sql === MGT180_LEASE_SQL) return { rows: [{ ...pending, ...over }] };
    if (sql === MGT180_TENANTS_SQL || sql.startsWith("SET") || sql.startsWith("RESET")) return { rows: [] };
    if (sql.includes("current_user")) return { rows: [{ role: "authenticated" }] };
    if (sql.includes("WITH versions")) {
      assert.deepEqual(args, [orgId, id]);
      return { rows: [{ locked, signatures: 0, voidedSigned: false, preparedTerms }] };
    }
    if (sql.includes("FROM esign_cases")) {
      assert.deepEqual(args, [id, orgId]);
      assert.match(sql, /halted.*sign_by IS NULL OR v.sign_by > clock_timestamp/);
      return { rowCount: open ? 1 : 0 };
    }
    return { rows: [{ role }] };
  };
  const result = await readMgt180Lease(session, id, { transaction: async (_actor, work) => work({ query } as never) });
  assert.equal(result.state, "ready");
  const { lease } = result;
  const terms = mgt180TermsEdit(lease);
  const html = renderToStaticMarkup(<Mgt180TermsCard id={id} lease={lease} lessor="Company" room={{ label: "A", href: "/" }}
    edit={terms.edit && !!lease.editor} locked={terms.locked} depositTab={false} />);
  return { editor: lease.editor, link: html.includes("mgt180-terms-edit"), html };
}

test("MGT-188-AC1/5 draft and pending corrections require an unsigned, active target and no final record", async () => {
  for (const status of ["draft", "pending_signature"]) {
    for (const esign of ["sent", "not_sent"]) {
      const result = await summary({ status, esign });
      assert.equal(result.link, true);
      assert.match(result.html, /edit=terms#lease-terms".*修改/);
      assert.deepEqual(result.editor, { open: false, preparedTerms, version: pending.updatedAt + "|0" });
    }
    for (const esign of ["fully_signed", "imported", "partially_signed"]) assert.ok(!(await summary({ status, esign })).link);
    assert.ok(!(await summary({ status, signed: true })).link);
  }
  for (const status of ["active", "ended", "terminated", "cancelled"]) assert.ok(!(await summary({ status })).link);
  assert.ok(!(await summary({ archiveState: "inherited" })).link);
  assert.ok(!(await summary({}, "accountant")).link);
  assert.ok(!(await summary({}, "manager", true)).link);
  const redacted = await summary({ rentMinor: "", depositMinor: "" }, "accountant");
  assert.doesNotMatch(redacted.html, /NT\$|修改/);
});

test("MGT-188-AC1 open keeps 修改, with only the role-specific refusal in place of the form", async () => {
  for (const role of ["admin", "manager"] as const) {
    const result = await summary({}, role, false, true);
    assert.ok(result.link && result.editor?.open);
  }
  assert.match(page, /editing\.open\s*\? <p role="alert">\{errorText\(t, role === "admin" \? "errors.leaseSigningOpen" : "errors.leaseSigningOpenAskAdmin"\)\}<\/p>\s*: <LeaseTermsForm/);
  assert.doesNotMatch(page, /作廢並修改/);
  assert.equal(errorText(makeT("zh-TW"), "errors.leasePreviouslySigned"), "此租約先前有人簽署過，目前無法修改租金和押金。金額有誤時，請先不要重新送出簽署。");
});

test("MGT-188-AC1/7 inline form keeps the draft and revision, saved status receives focus", () => {
  const form = read("src/components/lease-terms-form.tsx");
  assert.match(page, /<LeaseTermsForm key=\{id\} v3[\s\S]*billingEnabled=\{billing\}[\s\S]*updatedAt=\{editing.version\}/);
  assert.match(page, /query.saved === "rent".*<LeaseTermsSaved/);
  assert.match(form, /revealFormAlert\(saved.current\)[\s\S]*role="status".*i_rent_updated/);
  assert.match(form, /v3 && state.error === "errors.staleLease" \? renewalV3Copy\(locale\).stale/);
  assert.match(form, /name="updatedAt" value=\{v3 \? revision : updatedAt\}/);
  for (const field of ["rentValue", "months", "firstChoice", "reason"]) assert.ok(form.includes("value={" + field + "}"));
  assert.match(form, /actionUpdateLease\(prev, formData\)/);
  assert.doesNotMatch(form, /sendSigning|issuePortalInvite/);
});

test("MGT-188-AC3 resend keeps the earlier file only while the lease is unchanged", () => {
  assert.match(page, /preparedTerms=\{lease.editor\?\.preparedTerms\}/);
  assert.match(read("src/components/v3/m/leases/esign-panel.tsx"), /if \(preparedTerms\) data.preparedTerms = preparedTerms/);
  const html = renderToStaticMarkup(<SigningSendForm leaseId={id} pair="company_tenant" companySigner="" date="" foreign={[]}
    data={{ preparedTerms, organization: { name: "Fixture", timezone: "UTC", firm_kind: "self", created_by: "admin",
      today: "2030-01-01", maximum: "2030-01-31" }, tenants: [], companySigners: [], owners: [],
      ownerOption: false, defaultCompanySigner: null, onlineSendBlocked: false }} />);
  assert.match(html, /<input (?=[^>]*type="file")(?=[^>]*name="pdf")(?=[^>]*required="")[^>]*>/);
  const card = read("src/components/v3/m/leases/esign-card.tsx");
  assert.match(card, /const reusePdf = !!resend\?\.leaseTerms && resend\.leaseTerms === data\.preparedTerms;/);
  assert.match(card, /if \(reusePdf && resend && /);
  assert.match(card, /reusePdf=\{reusePdf\}/);
  assert.match(card, /SigningController key=\{props.data.preparedTerms\}/);
  assert.match(card, /form.set\("preparedTerms", data.preparedTerms/);
  assert.match(read("src/server/esign/actions-v3.ts"), /sendSigning3\(session, \{ leaseId, \.\.\.signing, preparedTerms \}/);
  assert.match(read("src/server/domain.ts"), /preparedTerms = await signingTermsOn[\s\S]*runLeaseCreateSigning\(session,.*preparedTerms/);
});

test("MGT-188-AC3 document fields only, compared before signing writes and inside the lease lock", () => {
  for (const key of ["lease_parties", "property_owners", "target_room_id", "target_unit_id", "start_date", "end_date",
    "rent_amount_minor", "deposit_amount_minor", "currency", "due_day", "prorate_first_period"]) assert.ok(SIGNING_TERMS_SQL.includes(key));
  assert.doesNotMatch(SIGNING_TERMS_SQL, /updated_at/);
  checkSigningTerms("same", "same");
  for (const pin of [undefined, "", "old"]) {
    assert.throws(() => checkSigningTerms(pin, "new"), error => refusalSentence(signingFailure(error).reason) === stale);
  }
  const source = read("src/server/esign/v3.ts");
  assert.match(source, /await lockSigningLeaseForCreate[\s\S]*checkSigningTerms\(input.preparedTerms,[\s\S]*await repo.createCase3/);
});
