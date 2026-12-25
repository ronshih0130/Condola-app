// MGT-158 / TEN-60 / OWN-37: which contract files leave the database, for every page and step of an online signing. A file is by far
// the largest thing the database holds for a lease, so it is read where it is shown, stamped or delivered, and nowhere else.
// The "says" tests describe what everybody sees and hold for any way of loading; the "reads" tests count the files.
// Synthetic rows in a disposable clone, local PDFs and captured verification codes only.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { Client } from "pg";
import { PDFDocument } from "pdf-lib";
import { signerState3 } from "../../lib/esign-signer-v3";
import { brandV3ReadForOrg } from "../brand-v3";
import { buildStoredConsent } from "../consent";
import { query, svc, withClient } from "../db";
import { ORG_ID } from "../ids";
import { insertTestAuthSession } from "../test-auth-session";
import { cloneTestDatabase } from "../test-database-clone";
import { disposableDbUrl } from "../test-disposable-db";
import type { Session } from "../types";
import { esignAvailableFor, esignEnabled } from "./access";
import { EsignFlow } from "./flow";
import { testMailCatalog } from "./mail-v3-fixture";
import type { TransactionRunner } from "./repo";
import * as signerUi from "./signer-ui";
import { EsignFlowV3 } from "./v3";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";
process.env.ESIGN_V3_MAIL_ENABLED = "true";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
/** Every file that a contract version's row has sent to the app, in order. */
const sent: string[] = [];
const run: TransactionRunner = (actor, work) => svc(actor, client => work(new Proxy(client, { get(target, key) {
  const value = Reflect.get(target, key, target);
  if (key !== "query") return typeof value === "function" ? value.bind(target) : value;
  return async (...args: unknown[]) => {
    const result = await Reflect.apply(target.query, target, args) as { rows?: Record<string, unknown>[] };
    if (/\besign_versions\b/.test(String(args[0]))) for (const row of result.rows ?? []) {
      for (const field of Object.values(row)) if (Buffer.isBuffer(field)) sent.push(sha(field));
    }
    return result;
  };
} }) as Client));

const mails: string[] = [];
const flow = new EsignFlowV3({
  run, secret: randomUUID(), catalog: { code: testMailCatalog.code, signing: null },
  font: () => readFile(new URL("../../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url)),
  mail: async message => {
    mails.push(/TEST (\d{6})/.exec(message.text ?? "")![1]);
    return { ok: true, provider: "cloudflare", messageId: randomUUID() };
  },
});
const content = new EsignFlow({ run });
const deps = { enabled: esignEnabled, brand: brandV3ReadForOrg, available: esignAvailableFor, flow, link: async () => null };
const ownerDeps = { ...deps, ownerFiles: flow.ownerLeaseFiles.bind(flow) };

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
test.before(async () => {
  clone = await cloneTestDatabase();
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true,"brand_v2":true,"brand_v3":true,"id_sign_gate_v2":true}',
    settings=coalesce(settings,'{}') || '{"collect_id":false,"require_id_before_sign":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  await query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='id_sign_gate_v2'`, [ORG_ID]);
});
test.after(async () => { await clone?.cleanup(); });

type Sent = { caseId: string; versionId: string };
async function person(name: string, kind: Session["kind"], role: Session["role"] = null): Promise<Session> {
  const userId = randomUUID(), email = userId + "@example.invalid";
  await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud)
    VALUES($1,$2,'{}',now(),now(),'authenticated','authenticated')`, [userId, email]);
  await query("INSERT INTO profiles(id,display_name) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET display_name=EXCLUDED.display_name", [userId, name]);
  if (role) await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')", [ORG_ID, userId, role]);
  return { userId, email, kind, role, name, sessionId: await withClient(c => insertTestAuthSession(c, userId)), orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("reconsent") };
}
/** A lease with two tenants, its property's owner, and the colleague who signs for the company. */
async function lease(roomLabel?: string) {
  const property = randomUUID(), unit = randomUUID(), id = randomUUID(), room = roomLabel ? randomUUID() : null;
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'信義路','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'2 樓',$4)", [unit, ORG_ID, property, room ? "by_room" : "whole_unit"]);
  if (room) await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,$4,'suite')", [room, ORG_ID, unit, roomLabel]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$4,$5,$6,'pending_signature',current_date,current_date+365,'TWD',0,0)`, [id, ORG_ID, property, unit, room ? null : unit, room]);
  const contact = async (s: Session) => {
    const contactId = randomUUID();
    await query("INSERT INTO contacts(id,org_id,user_id,email,is_owner,is_tenant,display_name) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [contactId, ORG_ID, s.userId, s.email, s.kind === "owner", s.kind === "tenant", s.name]);
    return contactId;
  };
  const tenants = [await person("陳怡君", "tenant"), await person("林志明", "tenant")], owner = await person("李屋主", "owner");
  for (const [i, tenant] of tenants.entries()) {
    await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)",
      [ORG_ID, id, await contact(tenant), i ? "co_tenant" : "primary"]);
  }
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2026-01-01')", [ORG_ID, property, await contact(owner)]);
  return { id, tenants, owner, company: await person("王怡君", "staff", "admin") };
}
type Lease = Awaited<ReturnType<typeof lease>>;
async function pdf(pages: number, size?: [number, number]) {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage(size);
  return new Uint8Array(await d.save());
}
async function send(l: Lease, pages: number): Promise<Sent> {
  const { caseId, versionId } = await flow.send(l.company, { leaseId: l.id, pair: "company_tenant", pdf: await pdf(pages), foreign: [] });
  return { caseId, versionId };
}
const digestOf = async (x: Sent) => (await query<{ d: string }>("SELECT content_digest AS d FROM esign_versions WHERE id=$1", [x.versionId])).rows[0].d;

type Row = { at: string; says: string; reads: string[] };
/** Records what each page or step says and which files it reads: "original 2" is what the parties of the second version were sent. */
function recorder(caseId: () => string) {
  const rows: Row[] = [];
  const note = async <T>(at: string, work: () => Promise<T>, says: (value: T) => string | Promise<string>) => {
    sent.length = 0;
    const value = await work(), read = [...sent];
    const versions = (await query<{ content_digest: string; final_digest: string | null }>(
      "SELECT content_digest, final_digest FROM esign_versions WHERE case_id=$1 ORDER BY created_at, id", [caseId()])).rows;
    const reads = read.map(file => versions.flatMap((v, i) => v.content_digest === file ? [`original ${i + 1}`] : v.final_digest === file ? [`signed ${i + 1}`] : [])[0] ?? "unknown");
    rows.push({ at, says: await says(value), reads });
    return value;
  };
  return { rows, note };
}
type View = Awaited<ReturnType<typeof flow.signerView>>;
/** The number of pages counts where it is shown: at the reading step. */
const viewSays = (v: View) => [signerState3(v), v.versionStatus, v.status, v.place, v.company ? "company" : "", ...(signerState3(v) === "review" ? [`${v.pages} pages`] : [])].join(", ");
const fileSays = async (f: { bytes: Uint8Array; digest: string }) => `${(await PDFDocument.load(f.bytes)).getPageCount()} pages, digest ${f.digest === sha(f.bytes) ? "of the file" : "of the whole file"}`;
const steps = {
  consent: (s: Session, x: Sent) => flow.step(s, { ...x, type: "consent" }),
  email: (s: Session, x: Sent) => flow.step(s, { ...x, type: "email" }),
  confirm: (s: Session, x: Sent) => flow.step(s, { ...x, type: "confirm", response: mails.at(-1)! }),
  review: (s: Session, x: Sent) => flow.step(s, { ...x, type: "review" }),
  sign: async (s: Session, x: Sent) => flow.step(s, { ...x, type: "sign", digest: await digestOf(x), ip: "127.0.0.1", userAgent: "fixture",
    strokes: [[{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 5 }]] }),
};
const stepSays = (r: object) => "completion" in r ? String(r.completion) : "saved";
/** One person goes through the four steps; the page is opened again after each, as it is in the browser. */
async function signs(note: ReturnType<typeof recorder>["note"], s: Session, x: Sent, pages: number) {
  const page = (at: string) => note(at, () => flow.signerView(s, x.caseId, x.versionId), viewSays);
  await page("opens the signing");
  await note("agrees", () => steps.consent(s, x), stepSays);
  await note("asks for a code", () => steps.email(s, x), stepSays);
  await page("sees the code step");
  await note("enters the code", () => steps.confirm(s, x), stepSays);
  await page("sees the reading step");
  for (let n = 1; n <= pages; n++) await note(`reads page ${n}`, () => content.pdf(s, x.caseId, x.versionId, false, n), fileSays);
  await note("has read it", () => steps.review(s, x), stepSays);
  await page("sees the signature step");
  await note("signs", () => steps.sign(s, x), stepSays);
  await page("sees it signed");
}
/** What a tenant's lease page asks about signing: the older list in its layout, then three questions of the page itself. */
const tenantPage = async (s: Session, leaseId: string) => {
  const older = await content.list(s, leaseId), task = await signerUi.signerLeaseUI3(s, leaseId, deps);
  return { older: older.versions.length, task: task?.status ?? null, voided: await signerUi.signerVoidedUI3(s, leaseId, deps), done: await signerUi.signerCompletedUI3(s, leaseId, deps) };
};
type TenantPage = Awaited<ReturnType<typeof tenantPage>>;
const tenantPageSays = (p: TenantPage) => `older ${p.older}, task ${p.task}, ${p.voided ? "voided" : "in force"}, ${p.done ? "signed file offered" : "no signed file"}`;
/** The staff lease page's signing card and record. */
const staffPage = async (l: Lease, x: Sent) => ({ card: await flow.view(l.company, l.id), log: await flow.log(l.company, x.caseId, x.versionId) });
const staffPageSays = ({ card, log }: Awaited<ReturnType<typeof staffPage>>) => `${card.mode === "online" ? card.state : card.mode}, ${log.filter(r => r.openedAt).length} opened, ${log.filter(r => r.identity === "email").length} checked, ${log.filter(r => r.signedAt).length} signed`;

const PLACE = "信義路 2 樓, company", ORIGINAL = ["original 1"], SIGNED = ["signed 1"];
/** Six pages and three signers, from sending to the signed file. */
let whole: Promise<Row[]> | undefined;
const wholeSigning = () => whole ??= (async () => {
  const l = await lease(), x = await send(l, 6), { rows, note } = recorder(() => x.caseId);
  await note("staff page while open", () => staffPage(l, x), staffPageSays);
  for (const s of [l.tenants[0], l.company, l.tenants[1]]) await signs(note, s, x, 6);
  await note("staff page after", () => staffPage(l, x), staffPageSays);
  await note("tenant page after", () => tenantPage(l.tenants[0], l.id), tenantPageSays);
  await note("tenant opens the signed file", () => content.pdf(l.tenants[0], x.caseId, x.versionId, true), fileSays);
  await note("staff open the signed file", () => content.pdf(l.company, x.caseId, x.versionId, true), fileSays);
  await note("staff open the original", () => content.pdf(l.company, x.caseId, x.versionId, false), fileSays);
  await note("owner page after", () => signerUi.ownerLeaseFilesUI3(l.owner, { leaseId: l.id }, ownerDeps), f => f ? `${f.completed ? "signed" : "open"}, ${f.pages} pages` : "nothing");
  await note("owner opens the signed file", () => flow.ownerFinalPdf(l.owner, l.id, x.caseId, x.versionId), fileSays);
  return rows;
})();
/** The version counts as being signed from the moment the first person agrees. */
const person3 = (version: string, own: "done" | "complete", after: string): [string, string, string[]][] => [
  ["opens the signing", `consent, ${version}, pending_consent, ${PLACE}`, []],
  ["agrees", "saved", []],
  ["asks for a code", "saved", []],
  ["sees the code step", `identity, signing, pending_identity, ${PLACE}`, []],
  ["enters the code", "saved", []],
  ["sees the reading step", `review, signing, pending_review, ${PLACE}, 6 pages`, ORIGINAL],
  ...[1, 2, 3, 4, 5, 6].map((n): [string, string, string[]] => [`reads page ${n}`, "1 pages, digest of the whole file", ORIGINAL]),
  ["has read it", "saved", ORIGINAL],
  ["sees the signature step", `signature, signing, pending_signature, ${PLACE}`, []],
  ["signs", own, ORIGINAL],
  ["sees it signed", `${own}, ${after}, completed, ${PLACE}`, []],
];
const WHOLE: [string, string, string[]][] = [
  ["staff page while open", "open, 0 opened, 0 checked, 0 signed", []],
  ...person3("sent", "done", "signing"), ...person3("signing", "done", "signing"), ...person3("signing", "complete", "completed"),
  ["staff page after", "completed, 3 opened, 3 checked, 3 signed", []],
  ["tenant page after", "older 0, task null, in force, signed file offered", []],
  // One page of evidence for each signature.
  ["tenant opens the signed file", "9 pages, digest of the file", SIGNED],
  ["staff open the signed file", "9 pages, digest of the file", SIGNED],
  ["staff open the original", "6 pages, digest of the file", ORIGINAL],
  // The card says how many pages the file has, and nothing else knows that yet.
  ["owner page after", "signed, 9 pages", SIGNED],
  ["owner opens the signed file", "9 pages, digest of the file", SIGNED],
];
test("six pages, three signers: what every page and step says", async () => {
  assert.deepEqual((await wholeSigning()).map(r => [r.at, r.says]), WHOLE.map(([at, says]) => [at, says]));
});
test("six pages, three signers: which files every page and step reads", async () => {
  assert.deepEqual((await wholeSigning()).map(r => [r.at, r.reads]), WHOLE.map(([at, , reads]) => [at, reads]));
});

/** Two cancelled versions of one and two pages, then one of three that is signed by all. */
let third: Promise<Row[]> | undefined;
const thirdVersion = () => third ??= (async () => {
  const l = await lease(), old: Sent[] = [], { rows, note } = recorder(() => old[0].caseId);
  for (const pages of [1, 2]) {
    const x = await send(l, pages);
    old.push(x);
    await note(`cancels version ${pages}`, () => flow.step(l.company, { ...x, type: "void", reason: "改約" }), stepSays);
  }
  const x = await send(l, 3);
  assert.equal(x.caseId, old[0].caseId);
  await signs(note, l.tenants[0], x, 3);
  for (const s of [l.tenants[1], l.company]) await signs(async (_at, work) => work(), s, x, 3);
  await note("staff page", () => staffPage(l, x), staffPageSays);
  await note("tenant page", () => tenantPage(l.tenants[0], l.id), tenantPageSays);
  for (const [i, v] of old.entries()) await note(`staff open version ${i + 1}`, () => content.pdf(l.company, v.caseId, v.versionId, false), fileSays);
  await note("tenant opens the signed file", () => content.pdf(l.tenants[0], x.caseId, x.versionId, true), fileSays);
  return rows;
})();
const THIRD: [string, string, string[]][] = [
  ["cancels version 1", "saved", []], ["cancels version 2", "saved", []],
  ["opens the signing", `consent, sent, pending_consent, ${PLACE}`, []],
  ["agrees", "saved", []], ["asks for a code", "saved", []],
  ["sees the code step", `identity, signing, pending_identity, ${PLACE}`, []],
  ["enters the code", "saved", []],
  ["sees the reading step", `review, signing, pending_review, ${PLACE}, 3 pages`, ["original 3"]],
  ...[1, 2, 3].map((n): [string, string, string[]] => [`reads page ${n}`, "1 pages, digest of the whole file", ["original 3"]]),
  ["has read it", "saved", ["original 3"]],
  ["sees the signature step", `signature, signing, pending_signature, ${PLACE}`, []],
  ["signs", "done", ["original 3"]],
  ["sees it signed", `done, signing, completed, ${PLACE}`, []],
  ["staff page", "completed, 3 opened, 3 checked, 3 signed", []],
  ["tenant page", "older 0, task null, in force, signed file offered", []],
  ["staff open version 1", "1 pages, digest of the file", ["original 1"]],
  ["staff open version 2", "2 pages, digest of the file", ["original 2"]],
  ["tenant opens the signed file", "6 pages, digest of the file", ["signed 3"]],
];
test("the third version of a contract: what every page and step says", async () => {
  assert.deepEqual((await thirdVersion()).map(r => [r.at, r.says]), THIRD.map(([at, says]) => [at, says]));
});
test("the third version of a contract: only its own file is read", async () => {
  assert.deepEqual((await thirdVersion()).map(r => [r.at, r.reads]), THIRD.map(([at, , reads]) => [at, reads]));
});

/** The database checks every file against its checksum, so a damaged one exists only once those checks are gone. This clone is ours. */
const UNREADABLE = new TextEncoder().encode("damaged");
async function replaceFile(x: Sent, column: "pdf_bytes" | "final_pdf_bytes", file: Uint8Array) {
  await withClient(async c => {
    await c.query("BEGIN");
    try {
      const checks = await c.query<{ name: string }>(`SELECT conname AS name FROM pg_constraint
        WHERE conrelid='public.esign_versions'::regclass AND contype='c' AND strpos(pg_get_constraintdef(oid), $1) > 0`, [`sha256(${column})`]);
      for (const { name } of checks.rows) await c.query(`ALTER TABLE public.esign_versions DROP CONSTRAINT "${name}"`);
      // The one guard that keeps a sent contract from being changed; every other rule stays on.
      await c.query("ALTER TABLE public.esign_versions DISABLE TRIGGER esign_version_guard");
      const changed = await c.query(`UPDATE public.esign_versions SET ${column}=$2 WHERE id=$1`, [x.versionId, Buffer.from(file)]);
      assert.equal(changed.rowCount, 1);
      await c.query("ALTER TABLE public.esign_versions ENABLE TRIGGER esign_version_guard");
      await c.query("COMMIT");
    } catch (error) { await c.query("ROLLBACK"); throw error; }
  });
}
const upTo = async (s: Session, x: Sent, step: "review" | "sign") => {
  await steps.consent(s, x); await steps.email(s, x); await steps.confirm(s, x);
  if (step === "sign") { await content.pdf(s, x.caseId, x.versionId, false); await steps.review(s, x); }
};
const fingerprint = async (x: Sent) => (await query<{ f: string }>(`SELECT md5(v.state::text || (SELECT count(*) FROM esign_audit_events a WHERE a.version_id=v.id)
  || (SELECT count(*) FROM esign_signature_images i WHERE i.version_id=v.id)) AS f FROM esign_versions v WHERE v.id=$1`, [x.versionId])).rows[0].f;

test("a damaged file is refused wherever it is shown or delivered, and nothing is saved", async () => {
  const l = await lease(), x = await send(l, 2), [first, second] = l.tenants;
  await upTo(first, x, "sign"); await steps.sign(first, x);
  await upTo(l.company, x, "sign"); await steps.sign(l.company, x);
  await upTo(second, x, "review");
  await replaceFile(x, "pdf_bytes", UNREADABLE);
  const before = await fingerprint(x);
  await assert.rejects(flow.signerView(second, x.caseId, x.versionId), "the reading step");
  assert.equal(await signerUi.signerLeaseUI3(second, l.id, deps), null);
  for (const [s, page] of [[second, 1], [second, undefined], [l.company, undefined]] as const) await assert.rejects(content.pdf(s, x.caseId, x.versionId, false, page), "a page or the file");
  await assert.rejects(steps.review(second, x), "has read it");
  assert.equal(await fingerprint(x), before);

  const signed = await lease(), z = await send(signed, 2);
  for (const s of [...signed.tenants, signed.company]) { await upTo(s, z, "sign"); await steps.sign(s, z); }
  // Brand 4.0's owner page names the home and the whole day.
  const kept = await signerUi.ownerLeaseFilesUI3(signed.owner, { leaseId: signed.id }, ownerDeps), today = (await query<{ d: string }>("SELECT to_char(now() AT TIME ZONE timezone,'YYYY-MM-DD') AS d FROM organizations WHERE id=$1", [ORG_ID])).rows[0].d;
  assert.equal(kept?.place, "信義路 2 樓"); assert.equal(kept?.signedOn, today); assert.equal(kept?.signedDate, today.slice(5).replace("-", "/"));
  const oneRoom = await lease("201"), unsigned = await signerUi.ownerLeaseFilesUI3(oneRoom.owner, { leaseId: oneRoom.id }, ownerDeps);
  assert.equal(unsigned?.place, "信義路 2 樓 201"); assert.equal(unsigned?.signedOn, null);
  await replaceFile(z, "final_pdf_bytes", UNREADABLE);
  for (const s of [signed.tenants[0], signed.company]) await assert.rejects(content.pdf(s, z.caseId, z.versionId, true), "the signed file");
  await assert.rejects(flow.ownerFinalPdf(signed.owner, signed.id, z.caseId, z.versionId), "the owner's signed file");
  assert.equal(await signerUi.ownerLeaseFilesUI3(signed.owner, { leaseId: signed.id }, ownerDeps), null, "the owner's card counts its pages");
});

test("an original that changed after it was read, still a PDF with as many pages: neither the first signer nor the last can sign it", async t => {
  const l = await lease(), x = await send(l, 2), last = await lease(), y = await send(last, 2);
  await upTo(l.tenants[0], x, "sign");
  for (const s of [...last.tenants, last.company]) await upTo(s, y, "sign");
  for (const s of last.tenants) await steps.sign(s, y);
  const other = await pdf(2, [300, 300]), lines: unknown[][] = [];
  t.mock.method(console, "error", (...line: unknown[]) => { lines.push(line); });
  for (const [who, signer, signing] of [["the first", l.tenants[0], x], ["the last", last.company, y]] as const) {
    await replaceFile(signing, "pdf_bytes", other);
    const before = await fingerprint(signing);
    lines.length = 0;
    await assert.rejects(steps.sign(signer, signing), (error: { reason?: string }) => error.reason === "Document digest mismatch", who);
    assert.equal(await fingerprint(signing), before, who);
    // Our only notice of it: one line, with the version and nothing about people or the contract.
    assert.deepEqual(lines, [["esign.sign original does not match its checksum", { versionId: signing.versionId }]], who);
  }
});

test("a damaged original: the pages that don't show it open", async () => {
  const l = await lease(), x = await send(l, 2), [first, second] = l.tenants;
  await upTo(first, x, "sign");
  await replaceFile(x, "pdf_bytes", UNREADABLE);
  assert.equal(signerState3(await flow.signerView(first, x.caseId, x.versionId)), "signature");
  assert.equal(signerState3(await flow.signerView(second, x.caseId, x.versionId)), "consent");
  const company = await signerUi.companySigningUI3(l.company, l.id, deps);
  assert.ok(company && "versionId" in company);
  assert.equal(staffPageSays(await staffPage(l, x)), "open, 1 opened, 1 checked, 0 signed");

  const signed = await lease(), z = await send(signed, 2);
  for (const s of [...signed.tenants, signed.company]) { await upTo(s, z, "sign"); await steps.sign(s, z); }
  await replaceFile(z, "pdf_bytes", UNREADABLE);
  assert.equal(tenantPageSays(await tenantPage(signed.tenants[0], signed.id)), "older 0, task null, in force, signed file offered");
  assert.equal(await fileSays(await content.pdf(signed.tenants[0], z.caseId, z.versionId, true)), "5 pages, digest of the file", "the signed file is another file");
});
