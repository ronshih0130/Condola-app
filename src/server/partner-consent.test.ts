import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Client } from "pg";
import { PartnerConsentFields, PartnerConsentScreen } from "../components/partner-consent-form";
import { PartnerConsentHistory, PartnerConsentHistoryView } from "../components/partner-consent-history";
import { makeT } from "../i18n";
import { partnerConsentStrings } from "../i18n/lanes/partner-consent";
import { partnerConsentReady } from "../lib/partner-consent-ready";
import { buildStoredConsent } from "./consent";
import { requireCurrentConsent } from "./consent-gate";
import {
  PARTNER_PRIVACY_MIN_VERSION, partnerConsentCovered, partnerDocumentConfig, partnerDocumentNumber, partnerGateEnabled, partnerVersionAtLeast,
  parsePartnerDocumentConfig, selectPartnerDocuments, type PartnerEvidence, type SelectedPartnerDocument,
} from "./partner-consent-rules";
import {
  partnerRequestMeta, partnerRuntime, readPartnerStateOn, recordPartnerConsentOn, verifiedPartnerDocuments,
  insertPartnerDocumentsOn, type PartnerConsentState, type PartnerRuntime,
} from "./partner-consent";
import { partnerTestRuntime, shownBy } from "./partner-consent-test-fixture";
import { formatTaipei } from "./time";
import { noPermHref } from "./perms";
import type { Session } from "./types";

const noop = async () => {};
const meta = { ip: "203.0.113.7", ua: "x".repeat(700) };
function staff(role: Session["role"] = "admin", state?: PartnerConsentState): Session {
  return {
    userId: "00000000-0000-4000-8000-000000000001", sessionId: "partner-unit",
    email: "person@example.com", name: "Person", kind: "staff", role,
    orgId: "00000000-0000-4000-8000-000000000003",
    liveOrgId: "00000000-0000-4000-8000-000000000002",
    environment: "sandbox", locale: "en", calendar: "gregorian", leaseId: null,
    consent: buildStoredConsent("reconsent"), partnerConsent: state,
  };
}
function docs(runtime = partnerTestRuntime()) {
  return selectPartnerDocuments("en", runtime.config, runtime.privacyVersion);
}
function attested(doc: SelectedPartnerDocument): PartnerEvidence {
  return { doc_type: doc.doc_type, version: doc.version, locale: doc.locale,
    document_sha256: doc.sha256, attested: true };
}
function fake(options: {
  role?: string; status?: string; billing?: boolean; consenter?: string | null;
  evidence?: PartnerEvidence[];
  evidenceUnavailable?: boolean;
} = {}) {
  const statements: { sql: string; values: unknown[] }[] = [];
  const client = { query: async (sql: string, values: unknown[] = []) => {
    statements.push({ sql, values });
    if (sql.includes("platform_settings")) return { rows: [{ value: "on" }] };
    if (sql.includes("feature_flags")) return {
      rows: [{ override: null, role: options.status && options.status !== "active" ? null : options.role ?? "admin" }],
    };
    if (sql.includes("FROM public.org_members")) return {
      rows: options.status && options.status !== "active" ? [] : [
        { role: options.role ?? "admin", is_billing_owner: options.billing ?? false },
      ],
    };
    if (sql.includes("FROM public.profiles")) return { rows: [{ consenter: options.consenter === undefined ? "Stored Signer" : options.consenter }] };
    if (sql.includes("SELECT doc_type, version")) {
      if (options.evidenceUnavailable) throw new Error("evidence unavailable");
      return { rows: options.evidence ?? [] };
    }
    return { rows: [] };
  } } as unknown as Client;
  return { client, statements };
}
function render(element: React.ReactElement) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "React");
  Object.defineProperty(globalThis, "React", { value: React, configurable: true, writable: true });
  try { return renderToStaticMarkup(element); }
  finally {
    if (previous) Object.defineProperty(globalThis, "React", previous);
    else Reflect.deleteProperty(globalThis, "React");
  }
}

import { PRIVACY_VERSION } from "./legal-versions";
const LATER = new Date(Date.parse(PRIVACY_VERSION) + 86_400_000).toISOString().slice(0, 10);
test("AC1 flag matrix: OFF, invalid values, strict company overrides", () => {
  for (const override of [undefined, null, true, false, "true", "false", 0, 1, {}]) {
    for (const flag of [undefined, null, "off", "", "invalid", true, false, {}]) {
      assert.equal(partnerGateEnabled(flag, override), false);
    }
    assert.equal(partnerGateEnabled("org", override), override === true);
    assert.equal(partnerGateEnabled("on", override), override !== false);
  }
});

test("AC1 OFF evaluates no documents, redirects, history or extra company reads for every staff role", async () => {
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    for (const value of [undefined, "off", "invalid", true]) {
      let reads = 0;
      const client = { query: async () => {
        reads++;
        return { rows: value === undefined ? [] : [{ value }] };
      } } as unknown as Client;
      const runtime = partnerTestRuntime();
      runtime.text = () => { throw new Error("OFF must not evaluate documents"); };
      const state = await readPartnerStateOn(client, staff(role), runtime);
      assert.deepEqual(state, { active: false, required: false, admin: false, documents: [] });
      assert.equal(reads, 1);
      assert.equal(await requireCurrentConsent(staff(role, state), "api"), null);
      assert.equal(await requireCurrentConsent(staff(role, state), "page", "/m/team"), null);
      assert.equal(await PartnerConsentHistory({ session: staff(role, state) }), null);
    }
  }
});

for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
  test(`AC2 AC3 partner ON rejects ${role} API/actions and redirects shallow and deep pages`, async () => {
    const runtime = partnerTestRuntime();
    const db = fake({ role });
    const state = await readPartnerStateOn(db.client, staff(role), runtime);
    assert.equal(state.active, true);
    assert.equal(state.required, true);
    assert.equal(state.admin, role === "admin");
    assert.ok(db.statements.slice(1).every((entry) => entry.values[0] === staff().liveOrgId));
    const session = staff(role, state);
    for (const path of ["/m", "/m/team", "/m/leases/abc/edit"]) {
      await assert.rejects(requireCurrentConsent(session, "page", path), (error: unknown) => {
        assert.equal((error as { digest: string }).digest, "NEXT_REDIRECT;replace;/partner-consent;307;");
        return true;
      });
    }
    await assert.rejects(requireCurrentConsent(session, "action"), /NEXT_REDIRECT/);
    const response = await requireCurrentConsent(session, "api");
    assert.equal(response?.status, 403);
    assert.equal(response?.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await response?.json(), { ok: false, error: "errors.consentRequired" });
    assert.equal(await requireCurrentConsent(staff(role, { ...state, required: false }), "api"), null);
    assert.equal(await requireCurrentConsent({ ...session, kind: "owner", role: null }, "api"), null);

    if (role === "manager") {
      const html = render(React.createElement(PartnerConsentScreen, {
        locale: session.locale, documents: state.documents, admin: state.admin, action: noop, logout: noop, name: "Stored Signer",
      }));
      assert.match(html, /data-testid="partner-consent-waiting"/);
      assert.match(html, /partner-consent-logout/);
      assert.doesNotMatch(html, /partnerConsentPage|partner-consent-submit|type="checkbox"/);
      assert.equal((html.match(/<form\b/g) ?? []).length, 1);
    }
  });
}

test("PLT-03 AC4 only privacy v3.0 is shown, with separate unchecked consent and authority boxes", async () => {
  for (const locale of ["zh-TW", "en"] as const) {
    const documents = await verifiedPartnerDocuments(locale, partnerTestRuntime());
    assert.ok(documents);
    const html = render(React.createElement(PartnerConsentScreen, {
      locale, documents, admin: true, action: noop, logout: noop, name: "Stored Signer",
    }));
    assert.match(html, /<button[^>]*disabled=""/);
    assert.doesNotMatch(html, /\schecked(?:=|\s|>)/);
    assert.equal((html.match(/type="checkbox"/g) ?? []).length, 2);
    assert.match(html, /name="partnerAuthority"/);
    assert.equal((html.match(/target="_blank" rel="noopener"/g) ?? []).length, 1);
    assert.deepEqual(html.match(/data-testid="partner-document-[^"]+"/g), ['data-testid="partner-document-privacy"']);
    assert.match(html, /name="partnerConsent"/);
    assert.match(html, /href="\/privacy"/);
    assert.ok(html.includes(`v3.0@${PRIVACY_VERSION}`));
    assert.ok(html.includes(partnerConsentStrings[locale].privacy));
    assert.doesNotMatch(html, /partner[-_ ]?agreement|合作夥伴合約|備忘錄|MOU\b/i);
    assert.ok(html.indexOf(partnerConsentStrings[locale].summary) < html.indexOf("<h2>"));
  }
  for (const agreement of [false, true]) {
    for (const authority of [false, true]) {
      assert.equal(partnerConsentReady(agreement, authority), agreement && authority);
      const fields = render(React.createElement(PartnerConsentFields, {
        locale: "en", documents: docs(), checked: agreement, authority,
        onChange: () => {}, onAuthorityChange: () => {},
      }));
      assert.equal((fields.match(/\schecked=""/g) ?? []).length, Number(agreement) + Number(authority));
      if (agreement && authority) continue;
      const db = fake();
      await assert.rejects(recordPartnerConsentOn(db.client, staff(), agreement, authority, meta, "Stored Signer", shownBy(partnerTestRuntime()), partnerTestRuntime()));
      assert.equal(db.statements.length, 0);
    }
  }
});

test("AC4 fresh active admin membership is locked; manager, suspended, removed and invited admins cannot sign", async () => {
  for (const options of [
    { role: "manager" }, { role: "admin", status: "suspended" },
    { role: "admin", status: "removed" }, { role: "admin", status: "invited" },
  ]) {
    const db = fake(options);
    await assert.rejects(recordPartnerConsentOn(db.client, staff(), true, true, meta, "Stored Signer", shownBy(partnerTestRuntime()), partnerTestRuntime()));
    assert.ok(!db.statements.some((entry) => entry.sql.includes("INSERT")));
  }
  for (const billing of [false, true]) {
    const db = fake({ role: "admin", billing });
    await recordPartnerConsentOn(db.client, staff(), true, true, meta, "Stored Signer", shownBy(partnerTestRuntime()), partnerTestRuntime());
    assert.ok(db.statements.some((entry) => entry.sql.includes("FOR UPDATE")));
    assert.ok(db.statements.some((entry) => entry.sql.includes("FROM public.org_members") && entry.sql.includes("FOR SHARE")));
    const insert = db.statements.find((entry) => entry.sql.includes("INSERT"))!;
    assert.match(insert.sql, /authority_attested, actor_role, consenter_name/);
    assert.equal(insert.values[5], billing ? "owner" : "admin");
    assert.equal(insert.values[6], "Stored Signer");
    assert.equal(String(insert.values[4]).length, 512);
    const evidence = JSON.parse(String(insert.values[2]));
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].doc_type, "privacy");
    assert.ok(evidence.every((entry: { sha256: string }) => /^[0-9a-f]{64}$/.test(entry.sha256)));
  }
});

test("F24 consent name is required on the form and stored independently of the profile", async () => {
  for (const consenter of ["", "  ", "\t", "x".repeat(201), "😀".repeat(201)]) {
    const db = fake({ consenter: "Stored Signer" });
    await assert.rejects(recordPartnerConsentOn(db.client, staff(), true, true, meta, consenter, shownBy(partnerTestRuntime()), partnerTestRuntime()),
      { message: "errors.partnerConsenterNameRequired" });
    assert.ok(!db.statements.some(({ sql }) => sql.includes("INSERT")));
  }
  for (const [profileName, submitted, expected] of [
    ["", "  Typed Signer  ", "Typed Signer"],
    ["Stored Signer", "Stored Signer", "Stored Signer"],
    ["", "😀".repeat(200), "😀".repeat(200)],
  ]) {
    const db = fake({ consenter: profileName });
    await recordPartnerConsentOn(db.client, { ...staff(), name: profileName }, true, true, meta, submitted, shownBy(partnerTestRuntime()), partnerTestRuntime());
    const insert = db.statements.find(({ sql }) => sql.includes("INSERT"))!;
    assert.equal(insert.values[6], expected);
    assert.ok(!db.statements.some(({ sql }) => sql.includes("public.profiles")));
  }
  for (const locale of ["zh-TW", "en"] as const) {
    for (const name of ["", "Stored Signer"]) {
      const html = render(React.createElement(PartnerConsentScreen, {
        locale, documents: docs(), admin: true, action: noop, logout: noop, name, error: "name",
      }));
      const input = html.match(/<input[^>]*name="consenterName"[^>]*>/)?.[0];
      assert.ok(input);
      assert.match(input, /required=""/);
      assert.ok(input.includes(`value="${name}"`));
      assert.ok(html.includes(makeT(locale)("i_name")));
      assert.ok(html.includes(makeT(locale)("i_field_required")));
      assert.doesNotMatch(html, /href="\/m\/account"/);
      assert.ok(!html.includes(partnerConsentStrings[locale].required));
    }
  }
  const submit = readFileSync(new URL("./partner-consent-submit.ts", import.meta.url), "utf8");
  assert.match(submit, /error\.key === "errors\.partnerConsenterNameRequired"\) \{\s*redirect\("\/partner-consent\?error=name"\);\s*\}/);
  assert.match(submit, /form\.get\("consenterName"\)/);
  const page = readFileSync(new URL("../app/partner-consent/page.tsx", import.meta.url), "utf8");
  assert.match(page, /name=\{session\.name\}/);
});

test("PLT-03 AC6 privacy evidence uses the served locale and requires a complete matching row", async () => {
  assert.equal(parsePartnerDocumentConfig(partnerDocumentConfig), partnerDocumentConfig);
  assert.throws(() => parsePartnerDocumentConfig({}));
  const duplicate = structuredClone(partnerDocumentConfig);
  duplicate.documents.privacy.push({ ...duplicate.documents.privacy[0] });
  assert.throws(() => parsePartnerDocumentConfig(duplicate));
  const runtime = partnerTestRuntime();
  const selected = docs(runtime);
  assert.equal(selected[0].fallback, true);
  assert.equal(selected[0].locale, "zh-TW");
  assert.equal(selectPartnerDocuments("zh-TW")[0].fallback, false);
  assert.ok(selectPartnerDocuments("unavailable", runtime.config, runtime.privacyVersion).every((doc) => doc.fallback));
  const verified = await verifiedPartnerDocuments("en", runtime);
  assert.ok(verified);
  const evidence = verified.map(attested);
  assert.equal(partnerConsentCovered(verified, evidence), true);
  assert.equal(partnerConsentCovered(verified, []), false);
  assert.equal((await readPartnerStateOn(fake({ evidence }).client, staff(), runtime)).required, false);
  const row = evidence[0];
  // Spec-Change: an acceptance counts from the minimum version on, so another date or another text of v3.0 is no mismatch.
  const mismatches = [
    { ...row, doc_type: "partner_agreement" }, { ...row, attested: false }, { ...row, attested: null },
    { ...row, version: `v2.9@${LATER}` }, { ...row, locale: "en" },
    { ...row, document_sha256: "" },
  ];
  for (const rows of [[], ...mismatches.map(item => [item]), mismatches]) {
    assert.equal((await readPartnerStateOn(fake({ evidence: rows }).client, staff(), runtime)).required, true);
  }
  const db = fake();
  // Simulate stale data from the two-document flow, outside today's type.
  const archived = { ...verified[0], doc_type: "partner_agreement" } as unknown as SelectedPartnerDocument;
  for (const invalid of [[], [archived], [...verified, archived], [...verified, ...verified]]) {
    await assert.rejects(insertPartnerDocumentsOn(db.client, staff().liveOrgId, staff().userId, invalid, meta));
  }
  assert.equal(db.statements.length, 0);
});

test("PLT-03 Gate A(e) requires the actual v3.0 text after company v2.1 consent", async () => {
  const entry = partnerDocumentConfig.documents.privacy[0];
  assert.equal(entry.version, "v3.0");
  assert.equal(entry.effective_date, PRIVACY_VERSION);
  assert.equal(entry.min_privacy_version, PRIVACY_VERSION);
  const text = readFileSync(resolve(entry.source), "utf8");
  const runtime = partnerTestRuntime(text);
  const [privacy] = (await verifiedPartnerDocuments("zh-TW", runtime))!;
  assert.equal(privacy.version, `v3.0@${PRIVACY_VERSION}`);
  assert.equal(privacy.sha256, createHash("sha256").update(text).digest("hex"));
  const old = { ...attested(privacy), version: "v2.1@2026-10-29" };
  const evidence = [old, { ...old, doc_type: "partner_agreement", version: "v0.1" }];
  const db = fake({ evidence });
  assert.equal((await readPartnerStateOn(db.client, staff(), runtime)).required, true);
  await recordPartnerConsentOn(db.client, staff(), true, true, meta, "Stored Signer", shownBy(runtime), runtime);
  const insert = db.statements.find(({ sql }) => sql.includes("INSERT INTO public.partner_agreement_consents"))!;
  assert.equal(db.statements.filter(({ sql }) => sql.includes("INSERT")).length, 1);
  const lookup = db.statements.find(({ sql }) => sql.includes("SELECT doc_type, version"))!;
  for (const { sql } of [lookup, insert]) {
    assert.match(sql, /c\.authority_attested IS TRUE/);
    assert.match(sql, /c\.actor_role IN \('owner', 'admin'\)/);
  }
  assert.match(insert.sql, /c\.document_sha256 = d\.sha256/);
  assert.deepEqual(JSON.parse(String(insert.values[2])), [{ ...privacy, fallback: true }]);
  const [signed] = JSON.parse(String(insert.values[2]));
  assert.equal(signed.version, privacy.version);
  assert.equal(signed.sha256, privacy.sha256);
  assert.match(insert.sql, /WHERE NOT EXISTS/);
  assert.ok(!db.statements.some(({ sql }) => /UPDATE public\.partner_agreement_consents/.test(sql)));
  assert.equal((await readPartnerStateOn(fake({ evidence: [...evidence, attested(privacy)] }).client, staff(), runtime)).required, false);
});

test("PLT-03 an enabled company stays gated if its privacy evidence cannot be read", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = fake({ evidenceUnavailable: true });
  const runtime = partnerTestRuntime();
  const state = await readPartnerStateOn(db.client, staff(), runtime);
  assert.deepEqual(state, { active: true, required: true, admin: true, documents: [] });
  assert.equal((await requireCurrentConsent(staff("admin", state), "api"))?.status, 403);
  await assert.rejects(recordPartnerConsentOn(db.client, staff(), true, true, meta, "Signer", shownBy(runtime), runtime));
  assert.ok(!db.statements.some(({ sql }) => sql.includes("INSERT")));
});

test("D privacy minimum/header failures retain an active gate, refuse signing and hide acceptance", async () => {
  const reports: unknown[] = [];
  for (const runtime of [
    partnerTestRuntime(undefined, "2026-10-22"),
    partnerTestRuntime(`# Privacy\n- 版本：v3.0\n- 生效日期：${LATER}\n`),
    partnerTestRuntime(`# Privacy\n- 版本：v2.1\n- 生效日期：${PRIVACY_VERSION}\n`),
    partnerTestRuntime("# Privacy\n- 生效日期：2026-10-27\n"),
    { ...partnerTestRuntime(), text: () => "changed privacy" },
  ]) {
    runtime.report = (entry) => reports.push(entry);
    const db = fake();
    const state = await readPartnerStateOn(db.client, staff(), runtime);
    assert.equal(state.active, true);
    assert.equal(state.required, true);
    assert.deepEqual(state.documents, []);
    assert.equal((await requireCurrentConsent(staff("admin", state), "api"))?.status, 403);
    const html = render(React.createElement(PartnerConsentScreen, {
      locale: "en", documents: state.documents, admin: true, action: noop, logout: noop, name: "Stored Signer",
    }));
    assert.ok(html.includes(partnerConsentStrings.en.unavailable));
    assert.match(html, /partner-consent-logout/);
    assert.doesNotMatch(html, /partner-consent-submit|partnerConsentPage|type="checkbox"/);
    await assert.rejects(recordPartnerConsentOn(db.client, staff(), true, true, meta, "Stored Signer", shownBy(runtime), runtime));
    assert.ok(!db.statements.some((entry) => entry.sql.includes("INSERT")));
  }
  assert.ok(reports.length >= 4);
  for (const report of reports) assert.deepEqual(Object.keys(report as object).sort(), ["doc_type", "locale"]);
});

// Spec-Change: a changed text asks a company again only when the minimum version is raised (Ron decides each time).
test("PLT-03 changed privacy bytes keep the acceptance while the minimum version stays", async () => {
  const first = partnerTestRuntime();
  const second = partnerTestRuntime(`# Privacy\n- 版本：v3.0\n- 生效日期：${PRIVACY_VERSION}\n\nRevised backup clause.\n`);
  const before = (await verifiedPartnerDocuments("en", first))!;
  const after = (await verifiedPartnerDocuments("en", second))!;
  assert.equal(after[0].version, `v3.0@${PRIVACY_VERSION}`);
  assert.equal(before[0].version, after[0].version);
  assert.notEqual(before[0].sha256, after[0].sha256);
  assert.equal(after[0].sha256, createHash("sha256").update(await second.text(after[0])).digest("hex"));
  const evidence = before.map(attested);
  const state = await readPartnerStateOn(fake({ evidence }).client, staff(), second);
  assert.equal(state.active, true);
  assert.equal(state.required, false);
  assert.equal(state.documents[0].sha256, after[0].sha256);
  assert.equal((await readPartnerStateOn(fake({ evidence }).client, staff(), { ...second, minimum: "v3.1" })).required, true);
  const badPrivacy: PartnerRuntime = {
    ...second,
    text: () => "tampered",
  };
  const covered = await readPartnerStateOn(fake({ evidence }).client, staff(), badPrivacy);
  assert.equal(covered.active, true);
  assert.equal(covered.required, true);
  assert.deepEqual(covered.documents, []);
  const bumped = partnerTestRuntime(`# Privacy\n- 版本：v3.0\n- 生效日期：${LATER}\n`, LATER);
  bumped.config.documents.privacy[0].effective_date = LATER;
  assert.equal((await readPartnerStateOn(fake({ evidence }).client, staff(), bumped)).required, false);
  const v2Evidence = after.map(doc => ({ ...attested(doc), version: "v2@2026-10-27" }));
  assert.equal((await readPartnerStateOn(fake({ evidence: v2Evidence }).client, staff(), second)).required, true);
});

test("a stored version is compared by its document number only, and strictly", () => {
  for (const [stored, minimum, counts] of [
    ["v3.0@2099-12-31", "v3.0", true], ["v3.0@2026-12-24", "v3.0", true], ["v3.1@2026-12-24", "v3.0", true],
    ["v3.10@2027-01-01", "v3.9", true], ["v4.0@2027-01-01", "v3.9", true], ["v10.0@2027-01-01", "v9.9", true],
    ["v2.1@2026-10-29", "v3.0", false], ["v2.10@2099-12-31", "v3.0", false], ["v3.0@2099-12-31", "v3.1", false], ["v3.9@2027-01-01", "v3.10", false],
    ["v3.0", "v3.0", false], ["v3@2026-12-24", "v3.0", false], ["3.0@2026-12-24", "v3.0", false], ["v3.0@", "v3.0", false],
    ["v3.0@2026-02-30", "v3.0", false], ["v3.0@2026-12-24@x", "v3.0", false], [" v3.0@2026-12-24", "v3.0", false], ["v3.0\n@2026-12-24", "v3.0", false],
    ["v03.0@2026-12-24", "v3.0", false], ["v3.0.1@2026-12-24", "v3.0", false], ["V3.0@2026-12-24", "v3.0", false], ["v3.0-draft@2026-12-24", "v3.0", false],
    ["", "v3.0", false], [null, "v3.0", false], [3, "v3.0", false], ["v3.0@2026-12-24", "", false], ["v3.0@2026-12-24", "3.0", false],
  ] as const) assert.equal(partnerVersionAtLeast(stored, minimum), counts, `${stored} from ${minimum}`);
});

test("the minimum is never higher than the document the app serves, in every language", async () => {
  assert.ok(partnerDocumentNumber(PARTNER_PRIVACY_MIN_VERSION), "the minimum is a number like v3.0");
  assert.equal(partnerRuntime.minimum, undefined, "the app has no other minimum");
  const runtime = { ...partnerRuntime, text: (entry: { source: string }) => readFileSync(resolve(entry.source), "utf8"), report: () => {} };
  for (const locale of new Set(["zh-TW", "en", ...partnerDocumentConfig.documents.privacy.map(entry => entry.locale)])) {
    const served = await verifiedPartnerDocuments(locale, runtime);
    assert.equal(served?.length, 1, `${locale}: the document can be read`);
    assert.ok(partnerDocumentNumber(served[0].version.split("@")[0]), `${locale}: its number can be read`);
    // Otherwise nobody of any company would get in, with nothing to accept that helps.
    assert.ok(partnerVersionAtLeast(served[0].version, PARTNER_PRIVACY_MIN_VERSION), `${locale}: ${served[0].version}`);
    assert.equal(partnerConsentCovered(served, served.map(attested)), true, locale);
  }
});

test("a document whose number can't be read is not offered and fails the check", async () => {
  for (const version of ["v3", "3.0", "v3.0-draft", "v03.0"]) {
    const runtime = partnerTestRuntime(`# Privacy\n- 版本：${version}\n- 生效日期：${PRIVACY_VERSION}\n`);
    runtime.config.documents.privacy[0].version = version;
    const row = { ...attested(docs()[0]), document_sha256: "a".repeat(64) };
    const state = await readPartnerStateOn(fake({ evidence: [row] }).client, staff(), runtime);
    assert.deepEqual([state.required, state.documents], [true, []], version);
  }
});

test("PLT-03 check script rejects minimum, date and privacy version mismatches", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "partner-consent-check-"));
  function write(path: string, text: string) {
    const target = resolve(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  const runtime = partnerTestRuntime();
  const script = resolve("scripts/partner-consent-check.mjs");
  function run() {
    return spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  }
  try {
    write("config/partner-consent-documents.json", JSON.stringify(runtime.config));
    for (const entries of Object.values(runtime.config.documents)) {
      for (const entry of entries) write(entry.source, await runtime.text(entry));
    }
    const unread = structuredClone(runtime.config);
    unread.documents.privacy[0].version = "v3";
    write("src/server/legal-versions.ts", `export const PRIVACY_VERSION = "${PRIVACY_VERSION}";\n`);
    write("config/partner-consent-documents.json", JSON.stringify(unread));
    assert.match(run().stderr, /privacy\/zh-TW: version must be a number like v3\.0/);
    write("config/partner-consent-documents.json", JSON.stringify(runtime.config));
    write("src/server/legal-versions.ts", 'export const PRIVACY_VERSION = "2026-10-22";\n');
    let result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`privacy/zh-TW: PRIVACY_VERSION 2026-10-22 < min ${PRIVACY_VERSION}`));
    write("src/server/legal-versions.ts", `export const PRIVACY_VERSION = "${PRIVACY_VERSION}";\n`);
    assert.equal(run().status, 0);
    write(runtime.config.documents.privacy[0].source, `# Privacy\n- 版本：v3.0\n- 生效日期：${LATER}\n`);
    result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`生效日期 header must equal PRIVACY_VERSION ${PRIVACY_VERSION}`));
    write(runtime.config.documents.privacy[0].source, `# Privacy\n- 版本：v3.0\n- 生效日期：${PRIVACY_VERSION}\n\nRevised backup clause.\n`);
    assert.equal(run().status, 0);
    write(runtime.config.documents.privacy[0].source, `# Privacy\n- 版本：v2.1\n- 生效日期：${PRIVACY_VERSION}\n`);
    result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /privacy\/zh-TW: 版本 header must equal v3\.0/);
    write(runtime.config.documents.privacy[0].source, await runtime.text(runtime.config.documents.privacy[0]));
    assert.equal(run().status, 0);
    const twoLocales = structuredClone(runtime.config);
    twoLocales.documents.privacy.push({ ...twoLocales.documents.privacy[0], locale: "en" });
    write("config/partner-consent-documents.json", JSON.stringify(twoLocales));
    result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /privacy: exactly one locale/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AC7 settings renders immutable consenter snapshot, versions and Taipei time without controls", () => {
  const date = "2026-10-27T12:30:00Z";
  const html = render(React.createElement(PartnerConsentHistoryView, {
    locale: "zh-TW", rows: [
      { doc_type: "privacy", version: "v2@2026-10-27", consented_at: date, consenter: "Stored Signer" },
      { doc_type: "partner_agreement", version: "v0.1", consented_at: date, consenter: "—" },
    ],
  }));
  assert.match(html, /合作夥伴合約/);
  for (const text of ["合規同意紀錄", "v2@2026-10-27", "v0.1", formatTaipei(date), "Stored Signer", "—"]) {
    assert.ok(html.includes(text));
  }
  assert.doesNotMatch(html, /<(?:form|input|button)\b/);
  const history = readFileSync(new URL("./partner-consent.ts", import.meta.url), "utf8");
  assert.match(history, /coalesce\(c\.consenter_name, '—'\)/);
});

test("AC8 new UI copy avoids prohibited terms and uses company terminology", () => {
  const banned = ["收租", "收款", "欠租", "已收", "入帳", "代收", "轉付", "金流", "統一編號", "含稅", "本公司", "事務所", "示範", "測試模式", "沙盒", "已驗證", "保證有效", "保證可報帳", "房東", "測試"];
  for (const [locale, copy] of Object.entries(partnerConsentStrings)) {
    for (const [key, text] of Object.entries(copy)) {
      for (const word of banned) assert.equal(text.includes(word), false, `${locale}.${key}: ${word}`);
    }
  }
  assert.equal(partnerConsentStrings["zh-TW"].waiting, "等待公司管理員同意");
  assert.equal(partnerConsentStrings["zh-TW"].authority, "本人有權代表公司同意");
  for (const file of [
    "../components/partner-consent-form.tsx", "../components/partner-consent-history.tsx",
    "../app/partner-consent/page.tsx", "../app/partner-agreement/page.tsx",
  ]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    for (const word of banned) assert.equal(source.includes(word), false, `${file}: ${word}`);
    assert.doesNotMatch(source, /房客|landlord/i);
  }
});

test("AC4 AC5 request evidence and entrypoint wiring preserve permissions and enforce both attestations", () => {
  const headers = new Map([["x-forwarded-for", "203.0.113.7, 10.0.0.1"], ["user-agent", "x".repeat(700)]]);
  assert.deepEqual(partnerRequestMeta({ get: (key) => headers.get(key) ?? null }), {
    ip: "203.0.113.7", ua: "x".repeat(512),
  });
  const gate = readFileSync(new URL("./consent-gate.ts", import.meta.url), "utf8");
  assert.match(gate, /consentCoversCurrent\(current\.consent \?\? null\).*requirePartnerConsent\(current, mode\)/);
  const session = readFileSync(new URL("./session.ts", import.meta.url), "utf8");
  assert.ok(session.indexOf("await readPartnerStateOn") < session.indexOf("await correctRetiredSampleAddresses"));
  const root = readFileSync(new URL("../app/layout.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(root, /partnerConsent/);
  const layout = readFileSync(new URL("../app/m/layout.tsx", import.meta.url), "utf8");
  assert.ok(layout.indexOf("await requireCurrentConsent") < layout.indexOf("await loadManagerChrome"));
  for (const role of ["manager", "accountant", "maintenance"] as const) {
    assert.equal(noPermHref("/m/settings", role), "/m/noperm?need=settings.edit");
  }
  assert.equal(noPermHref("/m/settings", "admin"), null);
  const signup = readFileSync(new URL("./signup.ts", import.meta.url), "utf8");
  const create = signup.slice(signup.indexOf("export async function createFirm"));
  assert.ok(create.indexOf("await passConsentGate") < create.indexOf("input.partnerAuthority !== true"));
  assert.ok(create.indexOf("input.partnerAuthority !== true") < create.indexOf('await client.query("BEGIN")'));
  assert.ok(create.indexOf("await insertSignupPartnerConsentOn") > create.indexOf("INSERT INTO org_members"));
  assert.ok(create.indexOf("await insertSignupPartnerConsentOn") < create.indexOf('await client.query("COMMIT")'));
  const actions = readFileSync(new URL("./signup-actions.ts", import.meta.url), "utf8");
  const submit = readFileSync(new URL("./partner-consent-submit.ts", import.meta.url), "utf8");
  for (const source of [actions, submit]) assert.match(source, /get\("partnerAuthority"\) === "on"/);
  const form = readFileSync(new URL("../components/firm-steps.tsx", import.meta.url), "utf8");
  assert.match(form, /partnerConsentReady\(partnerChecked, partnerAuthority\)/);
  assert.match(form, /data\.get\("partnerAuthority"\) !== "on"/);
  assert.ok(form.includes("disabled={!submitReady}"));
});

test("B-027 partner_consent_gate stays OFF while its DB check still demands a partner agreement", () => {
  // /partner-consent records privacy rows only. The newest definition of the B-027
  // DB check still requires a partner_agreement row, so turning on B-027's
  // partner_consent_gate would refuse every override change (42501). Keep that flag
  // OFF; change this pin only together with a privacy-only migration of the check.
  const dir = resolve("supabase/migrations");
  const defining = readdirSync(dir).filter(name => name.endsWith(".sql")).sort()
    .filter(name => /FUNCTION\s+app\.b027_require_partner_consent\s*\(/.test(readFileSync(resolve(dir, name), "utf8")));
  assert.ok(defining.length > 0, "app.b027_require_partner_consent is defined");
  const latest = readFileSync(resolve(dir, defining.at(-1)!), "utf8");
  assert.match(latest, /doc_type\s*=\s*'partner_agreement'/,
    "the B-027 check changed: update docs/privacy/partner-admission-check.md and this pin");
  const config = JSON.parse(readFileSync(resolve("config/partner-consent-documents.json"), "utf8"));
  assert.deepEqual(Object.keys(config.documents), ["privacy"],
    "/partner-consent asks for privacy only, so B-027 partner_consent_gate must stay OFF");
});
