import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Client } from "pg";
import { mgt190 } from "../../../../i18n/lanes/brand-v3-mgt190";
import { signerCopy3 } from "../../../../i18n/lanes/brand-v3-signer";
import type { SignerView3 } from "../../../../lib/esign-signer-v3";
import { cancelLease, cancelOfferOn } from "../../../../server/mgt190";
import { signerLeaseUI3, signerVoidedUI3, type SignerReadDeps } from "../../../../server/esign/signer-ui";
import type { Session } from "../../../../server/types";
import { SignerVoidedNotice3 } from "../../../esign-signer-v3-route";
import { CancelLease } from "./mgt180-cancel";

const read = (file: string) => readFileSync(file, "utf8");
const leaseId = randomUUID(), orgId = randomUUID();
const page = read("src/components/v3/m/leases/mgt180-page.tsx");

test("MGT-190-AC1/2 exact menu and confirmation copy with only affected items", () => {
  assert.match(page, /lease\.cancel\.open && role !== "admin"/);
  assert.match(page, /"blocked" in lease\.cancel \? mgt190\.moneyRecorded : mgt190\.askAdmin/);
  assert.equal(mgt190.moneyRecorded, "此租約已有付款紀錄，目前無法取消。");
  assert.equal(mgt190.askAdmin, "此租約已送出簽署。請由管理員作廢該份簽署後，再取消租約。");
  for (const open of [true, false]) for (const invited of [true, false]) {
    const html = renderToStaticMarkup(<CancelLease leaseId={leaseId} offer={{ version: "a".repeat(64), open, invited }}
      room="A" action={async () => "saved"} idempotencyKey={randomUUID()} />);
    assert.match(html, /確定取消此份租約？/);
    assert.match(html, /取消後無法復原。A可以重新出租。/);
    assert.equal(html.includes("目前的簽署會作廢，已完成的簽名亦不生效。"), open);
    assert.equal(html.includes("尚未使用的邀請會失效。"), invited);
    assert.match(html, /原因<textarea[^>]*required/);
    assert.match(html, /type="submit"[^>]*disabled[^>]*>取消租約/);
    assert.match(html, />返回<\/button>/);
    assert.doesNotMatch(html, />取消<\/button>/);
  }
  assert.equal(mgt190.stale, "狀態已變更，請重新整理。");
});

test("MGT-190-AC4/5 persistent staff instructions, scoped create, tenant and owner see no resend line", () => {
  assert.equal(mgt190.cancelled, "此租約已取消。");
  assert.equal(mgt190.manual, "系統不會通知租客，請自行告知。");
  assert.equal(mgt190.create, "建立新租約");
  assert.match(page, /leases\/new\?roomId=\$\{encodeURIComponent\(lease\.roomId \?\? lease\.unitId\)/);
  assert.equal(mgt190.tenant("公司"), "這份租約已取消。如有疑問，請聯絡公司。");
  for (const cancelled of [true, false]) {
    const view = { company: "公司", cancelled, versionStatus: "voided", reason: "private" } as unknown as SignerView3;
    const html = renderToStaticMarkup(<SignerVoidedNotice3 view={view} />);
    assert.match(html, /此份簽署已由公司作廢，你無需再簽署。/);
    assert.equal(html.includes(signerCopy3.voidedNext("公司")), !cancelled);
    assert.ok(!html.includes("private"));
  }
});

test("MGT-190-AC5 a cancellation notice never loads signer data for an accepted, unbound party", async () => {
  let reads = 0;
  const deps: SignerReadDeps = {
    enabled: () => true, brand: async () => true, available: async () => true,
    flow: {
      signerLeaseVersion: async () => ({ caseId: randomUUID(), versionId: randomUUID(), cancelledCompany: "Company" }),
      signerView: async () => { reads++; throw new Error("Document read"); }, tasks: async () => [],
    },
  };
  for (const kind of ["tenant", "owner"] as const) {
    const session = { kind, orgId } as Session;
    assert.equal(await signerLeaseUI3(session, leaseId, deps), null);
    assert.deepEqual(await signerVoidedUI3(session, leaseId, deps),
      { company: "Company", cancelled: true, versionStatus: "voided" });
  }
  assert.equal(reads, 0);
});

test("MGT-190-AC1/6/7 hidden on locked or private blockers, version covers each material change", async () => {
  const facts = { locked: false, signedBefore: false, signatures: 0, preparedTerms: "terms", open: false };
  const version = { id: randomUUID(), caseId: randomUUID(), status: "sent", open: true };
  const invite = { id: randomUUID(), live: true };
  let state: "clear" | "money" | null = "clear", revision = "before";
  const client = { query: async (sql: string, args: string[]) => {
    if (sql.includes("current_user")) return { rows: [{ role: "authenticated" }] };
    if (/^SET /.test(sql)) return { rows: [] };
    assert.deepEqual(args, [orgId, leaseId]);
    if (sql.includes("mgt190_cancel_state")) return { rows: [{ revision, enabled: true, state }] };
    if (sql.includes("FROM invitations")) return { rows: [invite] };
    assert.match(sql, /FROM esign_cases/);
    return { rows: [version] };
  } } as unknown as Client;
  const answer = () => cancelOfferOn(client, orgId, leaseId, facts);
  const show = async () => {
    const result = await answer();
    assert.ok(!result || !("blocked" in result));
    return result;
  };
  const old = process.env.ESIGN_ENABLED;
  try {
    process.env.ESIGN_ENABLED = "true";
    const offer = await show();
    assert.ok(offer?.open && offer.invited);
    assert.deepEqual(Object.keys(offer).sort(), ["invited", "open", "version"]);
    for (const change of [() => { facts.signatures++; }, () => { facts.preparedTerms = "edited"; },
      () => { version.id = randomUUID(); }, () => { invite.id = randomUUID(); }, () => { revision = "after"; }]) {
      const before = await show();
      change();
      assert.notEqual((await show())?.version, before?.version);
    }
    process.env.ESIGN_ENABLED = "false";
    assert.equal(await show(), undefined);
    version.open = false;
    invite.live = false;
    assert.equal((await show())?.invited, false);
    state = null;
    assert.equal(await show(), undefined);
    state = "money";
    assert.deepEqual(await answer(), { blocked: "money" });
    facts.locked = true;
    assert.equal(await answer(), undefined, "a bill or a contract stays without a message");
    facts.locked = false;
    state = "clear";
    facts.locked = true;
    assert.equal(await show(), undefined);
  } finally {
    if (old === undefined) delete process.env.ESIGN_ENABLED;
    else process.env.ESIGN_ENABLED = old;
  }
});

test("MGT-190-AC1/2 invalid actor or blank reason stops before DB", async () => {
  const input = { leaseId, version: "a".repeat(64), idempotencyKey: randomUUID(), reason: "   " };
  const staff = { kind: "staff", role: "admin", orgId, liveOrgId: orgId } as Session;
  await assert.rejects(cancelLease(staff, input), { key: "errors.required" });
  for (const role of ["maintenance", "accountant"] as const)
    await assert.rejects(cancelLease({ ...staff, role }, input), { key: "errors.forbidden" });
  for (const kind of ["tenant", "owner"] as const)
    await assert.rejects(cancelLease({ ...staff, kind, role: null }, input), { key: "errors.forbidden" });
});

test("MGT-190-AC8 cancellation clock preserves Privacy E guards, no ID policy rewrite", () => {
  const sql = read("supabase/migrations/20261231234900_mgt190_cancel_retention.sql");
  assert.match(sql, /NEW.status = 'cancelled'[\s\S]*interval '5 years'/);
  assert.match(sql, /l.status='cancelled'\s+AND c.retention_until='infinity'/);
  assert.match(sql, /CREATE TRIGGER esign_case_retention_update BEFORE UPDATE/);
  assert.doesNotMatch(sql, /id_document_delete_after|DELETE FROM|TRUNCATE/i);
});
