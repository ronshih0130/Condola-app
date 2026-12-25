// MGT-160-AC10. Exercise the real save callback on a recording connection.
// The disposable suite separately checks RLS, trigger side effects and lock waits.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FlowError } from "./errors";
import { makeT } from "../i18n";
import { errorText } from "../i18n/errors";
import { lineHash, LineError } from "./line/login-token";
import type { Client } from "pg";
import type { Session } from "./types";

function load(file: string, mocks: Record<string, unknown>) {
  const path = new URL(file, import.meta.url);
  const require = createRequire(path);
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((id: string) => id in mocks ? mocks[id] : require(id), exports);
  return exports;
}

async function recordingEdit(options: { joined?: boolean; foreign?: boolean; missing?: boolean; failed?: boolean; refusal?: Error } = {}) {
  const orgId = randomUUID(), ownerId = randomUUID(), inviteId = randomUUID();
  const session = { orgId, userId: randomUUID(), role: "manager", kind: "staff", environment: "live" } as Session;
  const queries: string[] = [];
  const reasons: unknown[] = [];
  const client = { query: async (sql: string, params: unknown[] = []) => {
    sql = sql.replace(/\s+/g, " ");
    queries.push(sql);
    if (sql.includes("set_config('app.change_reason'")) reasons.push(params[0]);
    if (sql.includes("mgt172_contact_joined")) return { rows: [{ joined: options.joined ?? false }] };
    if (/FROM invitations.*FOR UPDATE/.test(sql)) return { rows: options.missing ? [] : [{ id: inviteId, kind: "owner" }] };
    if (/FROM contacts.*FOR NO KEY UPDATE/.test(sql) || /FROM contacts.*AND is_owner/.test(sql)) {
      return { rows: options.foreign ? [] : [{ id: ownerId, email: "before@example.test", phone: null }] };
    }
    if (/UPDATE invitations/.test(sql)) {
      if (options.refusal) throw options.refusal;
      assert.match(sql, /kind\s*=\s*'owner'/);
      assert.match(sql, /status\s*=\s*'pending'/);
      assert.ok(params.includes(inviteId) && params.includes(orgId) && params.includes(ownerId));
      return { rowCount: options.failed ? 0 : 1, rows: [] };
    }
    if (/UPDATE contacts/.test(sql)) return { rowCount: 1, rows: [{ id: ownerId }] };
    return { rows: [] };
  } } as unknown as Client;
  const portfolio = load("./portfolio.ts", {
    "./db": { ...await import("./db"), tx: (_user: string, save: (c: Client) => Promise<unknown>) => save(client) },
  }) as typeof import("./portfolio");
  const save = (email = "after@example.test", role: Session["role"] = "manager") =>
    portfolio.updateOwner({ ...session, role }, ownerId, { name: "Owner", email, phone: "0900-000-201", propertyIds: [] });
  return { save, queries, reasons };
}

test("MGT-160-AC10 a correction withdraws the locked owner link in the edit transaction", async () => {
  const { save, queries, reasons } = await recordingEdit();
  const result = await save();
  const position = (pattern: RegExp) => queries.findIndex(sql => pattern.test(sql));
  assert.ok(position(/UPDATE invitations.*'revoked'/) >= 0, "the old owner link survived correction");
  const advisory = position(/pg_advisory_xact_lock/), invitation = position(/FROM invitations.*FOR UPDATE/);
  const contact = position(/FROM contacts.*FOR NO KEY UPDATE/);
  assert.ok(advisory >= 0 && advisory < invitation && invitation < contact && contact < position(/UPDATE contacts/));
  assert.ok(position(/app.change_reason/) >= 0);
  assert.deepEqual(reasons, ["owner_contact_corrected", ""]);
  assert.deepEqual(result, { withdrawn: true });
});

test("MGT-160-AC10 joined, missing and unchanged invitations never enter the withdrawal path", async () => {
  for (const options of [{ joined: true }, { missing: true }, {}]) {
    const { save, queries, reasons } = await recordingEdit(options);
    assert.deepEqual(await save(options.joined || options.missing ? undefined : " BEFORE@example.test "), { withdrawn: false });
    assert.ok(queries.some(sql => sql.includes("UPDATE contacts")));
    assert.ok(!queries.some(sql => sql.includes("UPDATE invitations")));
    assert.deepEqual(reasons, []);
  }
});

test("MGT-160-AC10 no unauthorized lock and no contact write after refused withdrawal", async () => {
  const forbidden = await recordingEdit(), foreign = await recordingEdit({ foreign: true });
  await assert.rejects(forbidden.save(undefined, "accountant"), /errors.forbidden/);
  assert.equal(forbidden.queries.length, 0);
  await assert.rejects(foreign.save(), /errors.notFound/);
  assert.ok(!foreign.queries.some(sql => sql.includes("pg_advisory") || sql.includes("invitations")));
  const failed = await recordingEdit({ failed: true });
  await assert.rejects(failed.save(), /errors.portalRenew/);
  assert.ok(!failed.queries.some(sql => sql.includes("UPDATE contacts")));
});

test("MGT-160-AC10 an open signing that still needs the link gets its own message", async () => {
  const refuse = (message: string) => Object.assign(new Error(message), { code: "23514" });
  const signing = await recordingEdit({ refusal: refuse("Signing invitation cannot rotate while signing is open") });
  await assert.rejects(signing.save(), { key: "errors.ownerSigningOpenAskAdmin" });
  await assert.rejects(signing.save(undefined, "admin"), { key: "errors.ownerSigningOpen" });
  assert.ok(!signing.queries.some(sql => sql.includes("UPDATE contacts")));
  const text = (key: string) => errorText(makeT("zh-TW"), key);
  assert.equal(text("errors.ownerSigningOpen"), "此屋主有一份簽署正在進行，目前無法更改手機或 Email。請先作廢該份簽署，再更正。在那之前，原本的邀請仍然可以使用，請儘快處理。");
  assert.equal(text("errors.ownerSigningOpenAskAdmin"), "此屋主有一份簽署正在進行，目前無法更改手機或 Email。請由管理員作廢該份簽署後，再更正。在那之前，原本的邀請仍然可以使用，請儘快處理。");
  const other = await recordingEdit({ refusal: refuse("Another check failed") });
  await assert.rejects(other.save(), error => !/ownerSigningOpen/.test(String(error)));
});

const warning = "儲存後，原本的邀請會失效，需要重新邀請。";
const saved = "已儲存，原本的邀請已失效。";
const t = makeT("zh-TW");

function controls(value?: string | boolean) {
  return load("../components/owner-contact.tsx", {
    react: { ...React, useState: (initial: unknown) => [value ?? initial, () => undefined] },
    "./locale": { useLocale: () => "zh-TW", useT: () => t },
  }) as typeof import("../components/owner-contact");
}

test("MGT-160-AC10 show the warning under just the changed field, only for an open owner invite", () => {
  for (const [field, before, after, changed] of [
    ["email", "a@example.test", "b@example.test", true],
    ["email", "A@example.test", " a@example.test ", false],
    ["email", "", "a@example.test", false],
    ["phone", "", "0900-000-201", false],
    ["phone", "0900-000-201", "+886900000201", false],
    ["phone", "+886900000201", "+886 900-000-201", false],
    ["phone", "+886900000201", "0900 000 201", false],
    ["phone", "+886900000201", "0900 000 210", true],
    ["phone", "+886900000201", "", true],
  ] as const) {
    for (const open of [false, true]) {
      const { OwnerContactField } = controls(after);
      const html = renderToStaticMarkup(<OwnerContactField field={field} open={open} saved={before}><input name={field} /></OwnerContactField>);
      assert.equal(html.includes(warning), open && changed);
      if (open && changed) assert.ok(html.indexOf(warning) > html.indexOf("<input"));
    }
  }
});

test("MGT-160-AC10 a directory save of a shared contact retires only the owner link, once", async () => {
  const contactId = randomUUID(), requestId = randomUUID(), orgId = randomUUID();
  const session = { kind: "staff", role: "manager", environment: "live", orgId, liveOrgId: orgId,
    userId: randomUUID(), sessionId: randomUUID() } as Session;
  const intent = { contactId, requestId, expected: "a".repeat(64), name: "Owner", email: addressForTest(), phone: "" };
  const result = { status: "recorded", request_id: requestId, outcome: "changed", recorded_at: new Date().toISOString() };
  let withdrawals = 0, persisted = addressForTest();
  const client = { query: async (sql: string) => {
    if (sql.includes("b015_edit_view")) return { rows: [{ view: { ...intent, state: "enabled", isOwner: true, email: persisted } }] };
    if (sql.includes("b015_edit_contact")) persisted = intent.email;
    if (sql.includes("FROM contacts")) return { rows: [{ email: persisted, phone: null, user_id: null }] };
    if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ locked: true }] };
    if (sql.includes("FROM invitations")) return { rows: [{ id: randomUUID(), kind: "owner" }] };
    if (sql.includes("mgt172_contact_joined")) return { rows: [{ joined: false }] };
    if (sql.includes("UPDATE invitations")) {
      assert.match(sql, /kind\s*=\s*'owner'/);
      withdrawals++;
      return { rowCount: 1, rows: [] };
    }
    return { rows: [{ result }] };
  } };
  const directory = load("./tenant-directory-edit.ts", {
    "./db": { withClient: (run: (c: typeof client) => Promise<unknown>) => run(client) },
  }) as typeof import("./tenant-directory-edit");
  assert.deepEqual(await directory.editDirectoryContact(session, intent), result);
  assert.equal(withdrawals, 1, "mixed contact retained an open owner invitation");
  assert.deepEqual(await directory.editDirectoryContact(session, intent), result);
  assert.equal(withdrawals, 1);
});

test("MGT-160-AC10 the notice opens a prefilled invitation without submitting, then disappears on reissue", () => {
  const email = addressForTest(), phone = "+886900000201";
  for (const open of [false, true]) {
    const { OwnerInviteArea } = controls(open);
    const render = (withdrawn: boolean, canInvite: boolean) => renderToStaticMarkup(
      <OwnerInviteArea {...{ withdrawn, canInvite, phone, email, name: "Owner" }}><button type="button">Copy</button></OwnerInviteArea>);
    const html = render(true, true);
    assert.ok(html.includes(saved));
    assert.match(html, /<button type="button"[^>]*>邀請屋主<\/button>/);
    assert.equal(html.includes(email), open);
    assert.equal(html.includes(phone), open);
    assert.doesNotMatch(html, /<form|type="submit"/);
    assert.ok(!render(false, true).includes(saved));
    assert.ok(!render(true, false).includes("邀請屋主"));
  }
});

function addressForTest() { return `${randomUUID()}@example.test`; }

test("MGT-160-AC10 both owner page branches show the field hint, then only the corrected invitation", async () => {
  const id = randomUUID(), email = addressForTest(), phone = "+886900000201";
  const navigation = { "next/navigation": { useRouter: () => ({}), usePathname: () => `/m/owners/${id}` } };
  const locale = { "./locale": { useT: () => t } };
  const fields = controls(addressForTest());
  const closedArea = controls(false).OwnerInviteArea, openArea = controls(true).OwnerInviteArea;
  const form = load("../components/owner-form.tsx", {
    "./owner-contact": fields, "./phone-field": load("../components/phone-field.tsx", locale),
  });
  let brand = false, withdrawn = false, open = false;
  const page = load("../app/m/owners/[id]/page.tsx", {
    "@/server/session": { getSession: async () => ({ role: "manager", kind: "staff", locale: "zh-TW" }) },
    "@/server/consent-gate": { requireCurrentConsent: async () => undefined },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
    "@/server/queries": { listProperties: async () => [], ownerEditor: async () => ({
      id, name: "Owner", email, phone: withdrawn ? phone : null, propertyIds: [], invitePending: !withdrawn,
    }) },
    "@/server/owner-invite-state": { ownerInviteState: async () => ({ revision: "1", open: !withdrawn, withdrawn }) },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => brand },
    "@/server/contact-notification-state": { readOwnerContactNotificationOff: async () => false },
    "@/server/b135b-custodian": { custodianSettingsEnabled: async () => false },
    "@/server/mgt176-payee": { m176Enabled: async () => false }, "@/server/statement-corrections": { openRentOf: async () => [] },
    "@/server/portal-invite": { portalLoginReady: async () => false },
    "@/server/invite-card": { inviteCardV3: async () => withdrawn ? { state: "none" } : { state: "pending", to: "masked" } },
    "@/server/owner-contact-actions": { actionCorrectOwner: () => assert.fail("unexpected submit") },
    "@/components/owner-form": form,
    "@/components/owner-contact": { OwnerInviteArea: (props: Parameters<typeof fields.OwnerInviteArea>[0]) =>
      React.createElement(open ? openArea : closedArea, props) },
    "@/components/portal-resend-entry": { PortalResendEntry: () => null },
    "@/components/portal-invite-button": load("../components/portal-invite-button.tsx", { ...navigation, ...locale }),
    "@/components/v3/m/invite-card": load("../components/v3/m/invite-card.tsx", navigation),
    "@/components/ui": { PageHeader: () => null, ErrorBanner: () => null },
  }) as typeof import("../app/m/owners/[id]/page");
  const render = async () => renderToStaticMarkup(await page.default({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) }));
  for (brand of [false, true]) {
    withdrawn = false; open = false;
    const before = await render();
    assert.equal(before.split(warning).length, 2);
    assert.ok(before.indexOf("owner-email") < before.indexOf(warning) && before.indexOf(warning) < before.indexOf("owner-phone"));
    assert.ok(before.includes(brand ? "v3-invite-sent-to" : "portal-invite-regenerate"));
    withdrawn = true;
    const after = await render();
    assert.ok(after.includes(saved) && after.includes("邀請屋主") && !after.includes(warning));
    assert.doesNotMatch(after, /invite-(copy|sent-to|regenerate|link|qr|resend)/);
    open = true;
    const preview = await render();
    assert.ok(preview.includes(saved) && preview.includes(brand ? "v3-invite-copy" : "portal-invite-copy"));
    assert.doesNotMatch(preview, /data-testid="(?:v3|portal)-invite-(sent-to|regenerate|link|qr|resend)"/);
    for (const value of [phone, email]) assert.equal(preview.split(value).length, 3);
  }
});

test("MGT-160-AC10 a withdrawn owner flow has no company context and cannot start LINE login", async () => {
  const proof = { browser: randomUUID(), csrf: randomUUID() }, handle = randomUUID();
  const channel = { id: randomUUID(), tenant_config_verified_at: new Date(), login_channel_id: randomUUID(),
    login_channel_secret_ref: randomUUID(), mode: "legacy" };
  const flow = { kind: "invite", persona: "owner", org_id: randomUUID(), contact_id: randomUUID(),
    browser_hash: lineHash(proof.browser), csrf_hash: lineHash(proof.csrf), line_channel_id: channel.id,
    invitation_id: randomUUID(), invitation_hash: lineHash(randomUUID()), expires_at: new Date(Date.now() + 60_000) };
  let writes = 0;
  const client = { query: async (sql: string) => {
    if (/^(UPDATE|INSERT)/.test(sql)) writes++;
    if (sql.includes("FROM app.b033_line_flows")) return { rows: [flow] };
    if (sql.includes("FROM line_channels")) return { rows: [channel] };
    if (sql.includes("FROM invitations")) return { rows: [{ kind: "owner", status: "revoked" }] };
    return { rows: [] };
  } } as unknown as Client;
  const line = load("./line/login-link.ts", {
    "../db": { withClient: (run: (c: Client) => Promise<unknown>) => run(client) },
    "./config": { readLineConfig: () => ({ platformEnabled: true }) },
  }) as typeof import("./line/login-link");
  assert.deepEqual(await line.inviteJoinViewOn(client, handle, proof), { lineJoin: true, joinDead: true });
  await assert.rejects(line.startLineLogin(handle, proof, "https://example.test"), (e: unknown) => e instanceof LineError && e.status === 404);
  await assert.rejects(line.admitFlow(handle, proof), (e: unknown) => e instanceof LineError && e.status === 404);
  assert.equal(writes, 0);
});

test("MGT-160-AC10 owner save redirects to the corrected owner only after withdrawal", async () => {
  const ownerId = randomUUID(), form = new FormData();
  form.set("ownerId", ownerId);
  form.set("email", addressForTest());
  form.set("phone", "0900-000-201");
  for (const withdrawn of [false, true]) {
    const paths: string[] = [];
    const actions = load("./owner-contact-actions.ts", {
      "next/navigation": { redirect: (path: string) => { paths.push(path); } },
      "./consent-gate": { requireCurrentConsent: async () => undefined },
      "./session": { getSession: async () => ({ role: "admin", kind: "staff" }) },
      "./portfolio": { updateOwner: async (_s: unknown, id: string, input: { phone: string }) => {
        assert.equal(id, ownerId);
        assert.equal(input.phone, "+886900000201");
        return { withdrawn };
      } },
    }) as typeof import("./owner-contact-actions");
    await actions.actionCorrectOwner(form);
    assert.deepEqual(paths, [withdrawn ? `/m/owners/${ownerId}` : "/m/owners"]);
  }
});

test("MGT-160-AC10 every refused save reloads the form with the stored contact", async () => {
  const ownerId = randomUUID(), form = new FormData(), paths: string[] = [];
  form.set("ownerId", ownerId);
  form.set("email", "refused@example.test");
  const actions = load("./owner-contact-actions.ts", {
    "next/navigation": { redirect: (path: string) => { paths.push(path); } },
    "./consent-gate": { requireCurrentConsent: async () => undefined },
    "./session": { getSession: async () => ({ role: "admin", kind: "staff" }) },
    "./portfolio": { updateOwner: async () => { throw new FlowError("errors.ownerSigningOpen"); } },
  }) as typeof import("./owner-contact-actions");
  await actions.actionCorrectOwner(form);
  await actions.actionCorrectOwner(form);
  const [first, second] = paths.map(path => new URL(path, "https://example.test"));
  assert.equal(first.pathname, `/m/owners/${ownerId}`);
  assert.equal(first.searchParams.get("error"), "errors.ownerSigningOpen");
  // The page keys the form on `try`, so the same refusal twice still replaces what was typed.
  assert.notEqual(first.searchParams.get("try"), second.searchParams.get("try"));
  assert.ok(!paths.join().includes("refused"));
  const page = readFileSync(new URL("../app/m/owners/[id]/page.tsx", import.meta.url), "utf8");
  // Once for each of the three pages: 4.0, 3.0 with the invitation, and any other owner.
  assert.equal(page.split('${query.try ?? ""}').length, 4);
});

test("PLT-74-AC7 the page of an owner who joined with LINE offers no invitation, in both languages", async () => {
  const id = randomUUID();
  let language: Session["locale"] = "zh-TW", brand = true, state: "joined" | "none" = "joined";
  const seen: Record<string, unknown>[] = [];
  const page = load("../app/m/owners/[id]/page.tsx", {
    "@/server/session": { getSession: async () => ({ role: "manager", kind: "staff", locale: language }) },
    "@/server/consent-gate": { requireCurrentConsent: async () => undefined },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
    "@/server/queries": { listProperties: async () => [], ownerEditor: async () => ({ id, name: "Owner", email: null, phone: null, propertyIds: [], invitePending: false }) },
    "@/server/owner-invite-state": { ownerInviteState: async () => ({ revision: "1", open: false, withdrawn: false }) },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => brand },
    "@/server/contact-notification-state": { readOwnerContactNotificationOff: async () => false },
    // Joining with LINE sets no password.
    "@/server/portal-invite": { portalLoginReady: async () => false }, "@/server/statement-corrections": { openRentOf: async () => [] },
    "@/server/invite-card": { inviteCardV3: async () => ({ state }) },
    "@/server/join-card": { joinCard: async () => state === "joined" ? { joined: {} } : null },
    "@/server/owner-contact-actions": { actionCorrectOwner: () => assert.fail("unexpected submit") },
    "@/components/owner-form": { OwnerForm: () => null },
    "@/components/owner-contact": { OwnerInviteArea: (props: { children?: React.ReactNode }) => <>{props.children}</> },
    "@/components/portal-resend-entry": { PortalResendEntry: () => <b>resend</b> },
    "@/components/portal-invite-button": { PortalInviteButton: (props: Record<string, unknown>) => { seen.push(props); return <i>{props.activated ? "active" : "copy"}</i>; } },
    "@/components/v3/m/invite-card": { InviteCardV3: () => <i>invite</i> },
    "@/components/v3/m/join-card": { JoinCardV3: () => <i>joined</i> },
    "@/components/ui": { PageHeader: () => null, ErrorBanner: () => null },
  }) as typeof import("../app/m/owners/[id]/page");
  // A link that staff made while the page still said otherwise can be open: it isn't sent again either.
  const shown = async () => [...renderToStaticMarkup(await page.default({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) })).matchAll(/<[ib]>(\w+)</g)].map(found => found[1]).join(" ");
  assert.equal(await shown(), "joined");
  language = "en";
  assert.equal(await shown(), "active", "the English page has no join card, and no button to invite either");
  state = "none";
  assert.equal(await shown(), "invite");
  brand = false;
  assert.equal(await shown(), "copy resend", "the older design is as it was");
  assert.equal(seen.length, 2);
});
