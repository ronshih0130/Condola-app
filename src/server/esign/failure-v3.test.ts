// MGT-158-AC24 / TEN-60-AC5; local edge spec B-001-s3-esign-review-edges.md.
import assert from "node:assert/strict";
import test from "node:test";
import { EsignDenied } from "./access";
import { signingFailure, preserveSigningFailure } from "./failure-v3";
import { refusalSentence } from "../../components/v3/m/leases/esign-model";
import { esignCopy } from "../../i18n/lanes/brand-v3-esign";
import { mapDbError } from "../errors";

for (const [message, code, sentence] of [
  ["Online signing already open", "open", "此租約已有一份進行中的簽署。如需重新送出，請先作廢該份簽署。"],
  ["Tenant required", "tenant", "此租約尚無租客，無法送出簽署。請先在租約中加入租客。"],
  ["Owner required", "owner", "此租約尚無屋主，無法送出簽署。請先在租約中加入屋主。"],
  ["Signer not eligible: company", "company", "王怡君目前無法代表安居物業簽署，請改選其他簽署人。"],
  ["Signing deadline over 30 days", "deadline", "簽署期限最長為送出後 30 天，請重新選擇日期。"],
  ["Resend too soon", "resend_too_soon", "23 秒後可重新寄送"],
  ["Resend limit", "resend_limit", "今天已重寄 5 次，請明天再試，或聯絡安居物業。"],
] as const) test(`AC24/AC5 safe action reason: ${code}`, () => {
  const denied = new EsignDenied(message); denied.vars = { retryAfterSeconds: 23 };
  const failure = signingFailure(denied);
  assert.equal(failure.reason, code);
  assert.equal(refusalSentence(failure.reason, "王怡君", "安居物業", failure.retryAfterSeconds), sentence);
  assert.equal(refusalSentence(code, "王怡君", "安居物業", 23, "en"), sentence);
  try { preserveSigningFailure(new Error(message)); }
  catch (error) { assert.equal(signingFailure(mapDbError(error)).reason, code); }
});
test("unknown errors and missing interpolation evidence never expose internals or editorial placeholders", () => {
  for (const error of [new Error("private database detail"), new EsignDenied("Signer not eligible"), new EsignDenied("Self managing signer required")]) {
    const result = signingFailure(error);
    assert.deepEqual(result, { ok: false, reason: "generic" });
    assert.equal(refusalSentence(result.reason), "沒有存成功，請再試一次。");
  }
  for (const code of ["company", "resend_limit", "resend_too_soon", "unknown"]) assert.equal(refusalSentence(code), esignCopy().saveFailure);
  // Spec-Change: MGT-185, the refusal for a held lease also has an English sentence.
  // MGT-191-AC5 adds English for the signing card. Untranslated messages still fall back to zh-TW.
  // Spec-Change: MGT-158 / MGT-172 — the refusals by the daily limit of test Emails also have English sentences (task of 2026-12-22).
  assert.deepEqual(esignCopy("en"), { ...esignCopy("zh-TW"), title: "Signing", send: "Send for signing",
    paper: "Switch to paper: Upload the signed lease", unsigned: "Not signed yet.", uploadPaper: "Upload the signed paper lease",
    readFailure: "We couldn't load this. Please try again.", retry: "Try again",
    leaseNotCreated: "The lease was not created.",
    mailSignersFailure: "There are more signers than test Emails allowed per day. Use fewer signers.",
    mailLimitFailure: "Today's limit for test emails has been reached. Nothing was sent this time. Please try again tomorrow.",
    held: "This lease has already started, or the tenant may have an earlier lease, so it can’t be signed online yet. Upload the signed paper lease." });
});

test("action results carry reason codes for send, step and signature failures, never raw messages", async () => {
  const { readFileSync } = await import("node:fs");
  const ts = await import("typescript");
  const { EsignUnavailable } = await import("./access");
  const code = ts.transpileModule(readFileSync("src/server/esign/actions-v3.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let error: unknown = new EsignDenied("Online signing already open"), refreshes = 0;
  let elsewhere: unknown = null; const asked: unknown[] = [];
  const mocks: Record<string, unknown> = {
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "next/headers": { headers: async () => new Map() },
    "next/navigation": { notFound: () => { throw new Error("404"); } },
    "next/cache": { revalidatePath: () => refreshes++ },
    "../brand-v3": { brandV3ReadForOrg: async () => true },
    "../consent-gate": { requireCurrentConsent: async () => {} },
    "../session": { getSession: async () => ({ orgId: "org" }) },
    "./access": { EsignUnavailable, esignEnabled: () => true, esignAvailableFor: async () => true },
    "./failure-v3": { signingFailure },
    "./mail-v3": await import("./mail-v3"),
    "./send-form-input": await import("./send-form-input"),
    "../invite-card": { signingInviteElsewhere: async (...args: unknown[]) => { asked.push(args); if (elsewhere instanceof Error) throw elsewhere; return elsewhere; } },
    "./send3": { sendSigning3: async () => { throw error; } },
    "./v3": { esignFlowV3: { step: async () => { throw error; } } },
  };
  const actions: Record<string, (input: unknown) => Promise<unknown>> = {};
  new Function("require", "exports", code)((name: string) => { assert.ok(name in mocks, name); return mocks[name]; }, actions);
  const form = new FormData();
  for (const [key, value] of Object.entries({ leaseId: "lease", pair: "company_tenant", caseId: "case", versionId: "version", step: "consent" })) form.set(key, value);
  form.set("pdf", new File(["%PDF-"], "contract.pdf"));
  for (const reason of ["Online signing already open", "Tenant required", "Owner required", "Signer not eligible: company", "Signing deadline over 30 days", "Resend limit", "private detail"]) {
    error = new EsignDenied(reason);
    for (const action of ["actionEsignSend3", "actionEsignStep3", "actionEsignSign3"]) {
      assert.deepEqual(await actions[action](action.endsWith("Sign3") ? { caseId: "case", versionId: "version", strokes: [], digest: "digest" } : form), { ...signingFailure(error), error: "errors.forbidden" });
    }
  }
  // MGT-160-AC9 / MGT-158-AC24: only this refusal names the other invitation, and only when this person may read it.
  assert.deepEqual(asked, []);
  const place = { name: "租客乙", role: "tenant", place: "信義路 2 樓", href: "/m/leases/other" };
  error = new EsignDenied("Invitation unavailable: errors.portalRenew");
  for (const [found, answer] of [[place, { reason: "invitation", elsewhere: place }], [null, { reason: "generic" }], [Error("private"), { reason: "generic" }]] as const) {
    elsewhere = found;
    assert.deepEqual(await actions.actionEsignSend3(form), { ok: false, error: "errors.forbidden", ...answer });
  }
  assert.deepEqual(asked, Array(3).fill([{ orgId: "org" }, "lease", false]));
  elsewhere = place;
  for (const reason of ["Invitation unavailable: errors.portalMismatch", "Invitation unavailable: errors.portalLocked"]) {
    error = new EsignDenied(reason);
    assert.deepEqual(await actions.actionEsignSend3(form), { ok: false, error: "errors.forbidden", reason: "generic" });
  }
  assert.equal(asked.length, 3);
  error = new EsignUnavailable("Email code unavailable");
  assert.deepEqual(await actions.actionEsignStep3(form), { ok: false, reason: "generic", error: "errors.generic" });
  const { MailDispatchError3 } = await import("./mail-v3");
  for (const outcome of ["paused", "rejected", "unknown"] as const) {
    error = new MailDispatchError3(outcome);
    assert.deepEqual(await actions.actionEsignStep3(form), { ok: false, error: "errors.generic", emailOutcome: outcome });
  }
  error = new EsignUnavailable("3.0 signing unavailable");
  await assert.rejects(actions.actionEsignStep3(form), /404/);
  assert.equal(refreshes, 0);
});

test("locked flow preserves a database refusal through the transaction sanitizer", async () => {
  const { EsignFlowV3 } = await import("./v3");
  const { buildStoredConsent } = await import("../consent");
  const flow = new EsignFlowV3({ enabled: () => true, run: async (_actor, work) => {
    try { return await work({} as import("./repo").Connection); } catch (error) { throw mapDbError(error); }
  } });
  Reflect.set(flow, "staffRead", async () => { throw new Error("Online signing already open"); });
  await assert.rejects(flow.sendForm({ consent: buildStoredConsent("reconsent") } as import("../types").Session, "lease"),
    (error: unknown) => signingFailure(error).reason === "open");
});

test("TEN-60-AC5 reducer cooldown survives transaction sanitization with remaining seconds", async () => {
  const { EmailResendCooldownError } = await import("./rules");
  try { preserveSigningFailure(new EmailResendCooldownError(23)); }
  catch (error) {
    assert.deepEqual(signingFailure(mapDbError(error)), { ok: false, reason: "resend_too_soon", retryAfterSeconds: 23 });
    return;
  }
  assert.fail("cooldown must throw");
});
