import "next/dist/server/node-environment-baseline";
import React from "react";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Client } from "pg";
import { GET as getPhoto } from "../app/api/vendor-jobs/[token]/photos/[id]/route";
import { GET as getAccount } from "../app/api/vendor-account/route";
import { POST as postDocuments } from "../app/api/vendor-documents/route";
import { POST as postEstimate } from "../app/api/vendor-estimate/route";
import { decideVendorCase } from "./b105-vendor-case";
import { buildStoredConsent } from "./consent";
import { vendorDocsV3Brand } from "./gs32-vendor-docs";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { centerVendorAccountOpen, centerVendorAccountPage, centerVendorItems } from "./notification-center";
import { PHOTO_BUCKET, ticketPhotoPath } from "./repair-rules";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { claimVendorAccount, inviteVendorAccount } from "./vendor-accounts";
import { vendorEstimateContext } from "./vendor-estimates";
import { vendorJobLinked } from "./vendor-notification-access";
import { createVendorDocumentInvite } from "./vendor-receipt";
import { approveVendorSharing, dispatchVendor, loadVendorJob } from "./vendor-repair";
import { vendorWorkbenchView } from "./vendor-workbench";

// VEN-01: a vendor reads what staff shared through vendor_link. While that switch is not in effect for the company, every
// open link is the waiting page. Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging). Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
type Company = { org: string; staff: Session; vendor: string; home: { property: string; unit: string | null; name: string; address: string } };
let db: Client, manager: Session, vendor: string, home: Company["home"], first: Company, second: Company;
const realFetch = globalThis.fetch, kept = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY, brand: process.env.BRAND_V2, app: process.env.APP_URL };
const reads: string[] = [], bytes = Uint8Array.of(255, 216, 255, 217);

/** vendor_link: whether the company's own switch is on (null: never set), and whether the company is on the global list. The second company is. */
async function vendorLink(company: boolean | null, listed: boolean) {
  await db.query("INSERT INTO public.platform_settings(key,value) VALUES('vendor_link',$1::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
    [JSON.stringify({ enabled: true, allowed_org_ids: listed ? [ORG_ID, ORG2_ID] : [ORG2_ID] })]);
  await db.query("UPDATE public.organizations SET feature_flags=(feature_flags-'vendor_link')||jsonb_strip_nulls(jsonb_build_object('vendor_link',$2::boolean)) WHERE id=$1", [ORG_ID, company]);
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  delete process.env.BRAND_V2;
  process.env.APP_URL = "http://127.0.0.1";
  process.env.SUPABASE_URL = "https://storage.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = randomBytes(32).toString("hex");
  // Storage answers every request, a signed address too, so a refusal is the server's own.
  globalThis.fetch = async (url, init) => {
    const font = String(url).match(/\/fonts\/[\w.-]+$/)?.[0]; // a document's own font
    if (font) return new Response(await readFile(`public${font}`));
    reads.push(String(url));
    return String(url).includes("/object/sign/")
      ? Response.json((JSON.parse(String(init?.body)) as { paths: string[] }).paths.map(path => ({ path, signedURL: `/object/sign/${path}` }))) : new Response(bytes);
  };
  const id = randomUUID(), coast = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [id, USERS.manager, randomBytes(32).toString("hex")]);
  manager = { role: "manager", sessionId: id, userId: USERS.manager, kind: "staff", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", name: "", email: "",
    locale: "zh-TW", calendar: "gregorian", leaseId: null };
  for (const flag of ["vendor_job_v3", "tenant_visit"]) await db.query("INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
    [flag, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await db.query("UPDATE public.organizations SET plan_tier='beta',feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID,
    JSON.stringify({ vendor_dispatch: true, vendor_job_v3: true, tenant_visit: true, repair_approvals: false, vendor_estimates: false, vendor_documents: false })]);
  vendor = (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,'Synthetic vendor','+886900000119','plumbing') RETURNING id::text`, [ORG_ID])).rows[0].id;
  const homeOf = async (org: string) => (await db.query(`SELECT p.id AS property,u.id AS unit,p.name,coalesce(nullif(btrim(p.address_display),''),p.name) AS address FROM public.properties p
    LEFT JOIN public.units u ON u.org_id=p.org_id AND u.property_id=p.id AND u.archived_at IS NULL WHERE p.org_id=$1 AND p.archived_at IS NULL AND p.currency='TWD' ORDER BY u.id IS NULL,p.id,u.id LIMIT 1`, [org])).rows[0];
  home = await homeOf(ORG_ID);
  first = { org: ORG_ID, staff: manager, vendor, home };
  // A second company of the same vendor, whose own switch is always on.
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [coast, USERS.coastAdmin, randomBytes(32).toString("hex")]);
  await db.query("UPDATE public.organizations SET plan_tier='beta',feature_flags=feature_flags||'{\"vendor_dispatch\":true,\"vendor_link\":true,\"repair_approvals\":false}'::jsonb WHERE id=$1", [ORG2_ID]);
  second = { org: ORG2_ID, staff: { ...manager, role: "admin", sessionId: coast, userId: USERS.coastAdmin, orgId: ORG2_ID, liveOrgId: ORG2_ID }, home: await homeOf(ORG2_ID),
    vendor: (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
      VALUES($1,true,'Synthetic vendor','+886900000119','plumbing') RETURNING id::text`, [ORG2_ID])).rows[0].id };
});
test.after(async () => {
  globalThis.fetch = realFetch;
  for (const [name, value] of [["SUPABASE_URL", kept.url], ["SUPABASE_SERVICE_ROLE_KEY", kept.key], ["BRAND_V2", kept.brand], ["APP_URL", kept.app]] as const)
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { await db?.end(); } finally { await clone?.cleanup(); }
});

/** A repair of its own words with a tenant's photo and one the vendor added, and the link that was sent for it. */
async function sent(at: Company = first) {
  const word = `word${randomUUID().slice(0, 8)}`;
  const ticket = (await db.query(`INSERT INTO public.maintenance_tickets(org_id,property_id,unit_id,ticket_number,title,description,status)
    SELECT $1,$4,$5,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$1),$2,$3,'open' RETURNING id::text`,
  [at.org, `${word} title`, `${word} text`, at.home.property, at.home.unit])).rows[0].id as string;
  const { jobId, url } = await dispatchVendor(at.staff, ticket, { vendorId: at.vendor, vendorName: "", vendorPhone: "", contactWindow: `${word} window` }, "http://127.0.0.1");
  const photo = async (job: string | null) => {
    const file = randomUUID();
    await db.query("INSERT INTO public.files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes) VALUES($1,$2,$3,$4,$5,'image/jpeg',4)",
      [file, at.org, PHOTO_BUCKET, ticketPhotoPath(at.org, ticket, file, "image/jpeg"), `${word}.jpg`]);
    return (await db.query("INSERT INTO public.ticket_attachments(org_id,ticket_id,file_id,vendor_job_id,phase) VALUES($1,$2,$3,$4,$5) RETURNING id::text",
      [at.org, ticket, file, job, job ? "after" : null])).rows[0].id as string;
  };
  return { word, ticket, jobId, token: new URL(url).pathname.split("/").at(-1)!, photos: [await photo(null), await photo(jobId)] };
}
type Sent = Awaited<ReturnType<typeof sent>>;
async function page(token: string, path: "" | "photos" | "time" | "done" | "estimate" = "") {
  (globalThis as Record<string, unknown>).React ??= React;
  const [{ workAsyncStorage }, { workUnitAsyncStorage }, { RequestCookies }, { RequestCookiesAdapter }, { AppRouterContext }, { renderToReadableStream }] = await Promise.all([
    import("next/dist/server/app-render/work-async-storage.external"), import("next/dist/server/app-render/work-unit-async-storage.external"),
    import("next/dist/server/web/spec-extension/cookies"), import("next/dist/server/web/spec-extension/adapters/request-cookies"),
    import("next/dist/shared/lib/app-router-context.shared-runtime"), import("react-dom/server.edge")]);
  const Page = (path === "photos" ? await import("../app/v/[token]/photos/page") : path === "time" ? await import("../app/v/[token]/time/page")
    : path === "done" ? await import("../app/v/[token]/done/page") : path === "estimate" ? await import("../app/v/[token]/estimate/page") : await import("../app/v/[token]/page")).default as (p: unknown) => Promise<React.ReactElement>;
  const cookies = RequestCookiesAdapter.seal(new RequestCookies(new Headers({ cookie: "condola_locale=zh-TW" })));
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
  return workAsyncStorage.run({ route: "/v/[token]" } as never, () => workUnitAsyncStorage.run({ type: "private-cache", cookies } as never, async () => {
    let element: React.ReactElement;
    try { element = await Page({ params: Promise.resolve({ token }), searchParams: Promise.resolve({}) }); }
    catch (error) { return { html: "", sent: "", refused: String((error as { digest?: string }).digest ?? error) }; }
    // What the browser is sent as props of client components (the page's own element tree), drawn or not.
    const sent = JSON.stringify(element, (k, v) => k === "_owner" || k === "_store" || k === "_debugInfo" || k === "_debugStack" || k === "_debugTask" ? undefined : v);
    const stream = await renderToReadableStream(React.createElement(AppRouterContext.Provider, { value: router as never }, element));
    await stream.allReady;
    return { html: await new Response(stream).text(), sent, refused: null };
  }));
}
const status = async (s: Sent, id: string) => (await getPhoto(new Request("https://example.invalid"), { params: Promise.resolve({ token: s.token, id }) })).status;

/** The waiting page and nothing else: no word of the repair, no place, no photo, on every page of the link and by address. */
async function onlyWaiting(s: Sent, label: string, inEffect = false) {
  const job = await loadVendorJob(s.token) as Awaited<ReturnType<typeof loadVendorJob>> & { expiresAt?: string };
  assert.deepEqual({ ...job, currency: "" }, { title: "", description: "", address: "", place: "", window: "", currency: "", reported: false, issuePhotos: [], donePhotos: [],
    // In effect the loader also knows how the repair stands and until when the link runs, as before; the page says neither.
    ...(inEffect ? { status: "assigned", expiresAt: job?.expiresAt } : {}),
    vendorLink: { capability: "write", sharingApproved: false, typeFields: [] } }, label);
  if (inEffect) assert.ok(job?.expiresAt, label);
  const first = await page(s.token);
  assert.equal(first.refused, null, label);
  assert.match(first.html, /data-testid="vendor-sharing-waiting"/, label);
  assert.doesNotMatch(first.html, /<form|<img|vendor-photo|vendor-address|vendor-issue/, label);
  for (const text of [s.word, home.name, home.address, "Shared text", ...s.photos]) for (const where of [first.html, first.sent]) assert.ok(!where.includes(text), `${label}: ${text}`);
  for (const path of ["photos", "time", "done"] as const) assert.match((await page(s.token, path)).refused ?? "shown", /404/, `${label}: ${path}`);
  const before = reads.length;
  for (const id of s.photos) assert.equal(await status(s, id), 404, label);
  assert.equal(reads.length, before, `${label}: storage is not asked`);
}

for (const brand of [true, false]) for (const [label, company, listed] of [["the company's switch is off", false, true], ["the company is not on the global list", true, false]] as const)
  test(`${label}, ${brand ? "current" : "earlier"} design: every open link is the waiting page`, async () => {
    await db.query("UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object('brand_v2',$2::boolean,'brand_v3',$2::boolean) WHERE id=$1", [ORG_ID, brand]);
    await vendorLink(true, true);
    const open = await sent(), shared = await sent(), accepted = await sent();
    for (const s of [shared, accepted]) await approveVendorSharing(manager, s.ticket, s.jobId, { description: "Shared text", attachmentIds: [s.photos[0]] });
    if (brand) assert.equal((await decideVendorCase(accepted.token, { requestId: randomUUID(), decision: "accepted", agreedOn: null, reason: null })).status, "recorded");
    await vendorLink(company, listed);
    const later = await sent();
    for (const [name, s] of Object.entries({ open, shared, accepted, later })) await onlyWaiting(s, name);
    // Back in effect: what staff had shared is there again, and nothing of the other two.
    await vendorLink(true, true);
    for (const s of [open, later]) await onlyWaiting(s, "nothing shared", true);
    for (const s of [shared, accepted]) {
      const html = (await page(s.token)).html;
      assert.ok(html.includes("Shared text") && !html.includes(`${s.word} t`));
      assert.deepEqual([await status(s, s.photos[0]), await status(s, s.photos[1])], [200, 200]);
    }
  });

const notInEffect = [["switched off", false, true], ["never set", null, true], ["not on the global list", true, false]] as const;
/** Other switches, on for both companies: the platform's list and each company's own. */
async function on(keys: string[], value = true) {
  await db.query(`INSERT INTO public.platform_settings(key,value) SELECT k,$2::jsonb FROM unnest($1::text[]) k ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`,
    [keys, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] })]);
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||(SELECT jsonb_object_agg(k,$3::boolean) FROM unnest($2::text[]) k) WHERE id=ANY($1::uuid[])", [[ORG_ID, ORG2_ID], keys, value]);
}

test("the vendor's account: a company without vendor_link is left out of the lists, the amounts and the notifications, the other one is complete", async () => {
  await vendorLink(true, true);
  await on(["vendor_account", "vendor_workbench", "notification_center_v2", "brand_v2", "brand_v3"]);
  const user = randomUUID(), credential = randomUUID(), consent = buildStoredConsent("portal");
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [user, `${user}@example.invalid`]);
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), user, createHash("sha256").update(credential).digest("hex")]);
  await db.query("INSERT INTO public.consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const jobs = [];
  const own = (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,'Synthetic vendor with an account','+886900000120','plumbing') RETURNING id::text`, [ORG_ID])).rows[0].id as string;
  for (const at of [{ ...first, vendor: own }, second]) {
    const s = await sent(at);
    await approveVendorSharing(at.staff, s.ticket, s.jobId, { description: `Shared ${s.jobId}`, attachmentIds: [] });
    const invite = await inviteVendorAccount(at.staff, at.vendor, user);
    assert.ok(invite.status === "invited" && invite.invitation);
    assert.equal((await claimVendorAccount(credential, invite.invitation)).status, "claimed");
    // A cost that staff confirmed and that is still to be paid.
    await db.query("UPDATE public.repair_vendor_jobs SET reported_at=now(),reported_cost_minor=120000,confirmed_at=now() WHERE id=$1", [s.jobId]);
    jobs.push({ ...s, at });
  }
  const [mine, other] = jobs;
  const answer = async () => {
    const response = await getAccount(new Request("http://127.0.0.1/api/vendor-account", { headers: { cookie: `condola_session=${credential}; condola_org=${ORG_ID}` } }));
    assert.equal(response.status, 200);
    return response.text();
  };
  const bells = async (org: string) => (await centerVendorAccountPage(credential, org)).items;
  const complete = async (job: typeof mine, label: string) => {
    assert.ok((await answer()).includes(`Shared ${job.jobId}`), label);
    const view = await vendorWorkbenchView(credential, job.at.org, "zh-TW");
    assert.ok(view.status === "ready", label);
    assert.deepEqual([view.jobs, view.payments].map(rows => rows.map(row => [row.jobId, row.item])), [[[job.jobId, `Shared ${job.jobId}`]], [[job.jobId, `Shared ${job.jobId}`]]], label);
    assert.equal(await vendorJobLinked(credential, job.at.org, job.jobId), true, label);
    assert.deepEqual((await bells(job.at.org)).map(row => [row.kind, row.read_at]), [["vendor_job_assigned", null]], label);
  };
  for (const job of jobs) await complete(job, "in effect");
  const [bell] = await bells(ORG_ID);
  for (const [label, company, listed] of notInEffect) {
    await vendorLink(company, listed);
    const text = await answer();
    for (const word of [mine.jobId, mine.ticket, mine.word, home.name]) assert.ok(!text.includes(word), `${label}: ${word}`);
    assert.deepEqual(await vendorWorkbenchView(credential, ORG_ID, "zh-TW"), { status: "ready", jobs: [], payments: [] }, label);
    assert.equal(await vendorJobLinked(credential, ORG_ID, mine.jobId), false, label);
    assert.deepEqual(await centerVendorAccountPage(credential, ORG_ID), { items: [], continuation: null }, label);
    assert.equal(await centerVendorAccountOpen(credential, ORG_ID, bell.recipient_id), null, label);
    // The link's own list of messages: kinds and times, never a word of the repair.
    const link = await centerVendorItems(mine.token);
    assert.deepEqual(link.items.map(row => [row.kind, Object.keys(row).sort()]), [["vendor_job_assigned", ["continuation", "kind", "occurred_at", "read_at", "recipient_id"]]], label);
    await complete(other, label);
  }
  // A switch that can't be read: no list at all.
  await vendorLink(true, true);
  await db.query("ALTER TABLE public.platform_settings RENAME TO platform_settings_away");
  try {
    assert.notEqual((await getAccount(new Request("http://127.0.0.1/api/vendor-account", { headers: { cookie: `condola_session=${credential}` } }))).status, 200);
    assert.deepEqual(await vendorWorkbenchView(credential, ORG_ID, "zh-TW"), { status: "error" });
    await assert.rejects(centerVendorAccountPage(credential, ORG_ID));
  } finally { await db.query("ALTER TABLE public.platform_settings_away RENAME TO platform_settings"); }
  // Back in effect: complete again, and the message was never marked as read meanwhile.
  await complete(mine, "back");
  assert.equal((await centerVendorAccountOpen(credential, ORG_ID, bell.recipient_id))?.destination?.ref, mine.jobId);
});

test("the estimate page: without vendor_link it goes to the waiting page and the server takes no estimate", async () => {
  await vendorLink(true, true);
  await on(["vendor_estimates", "repair_approvals"], false);
  const s = await sent();
  await approveVendorSharing(manager, s.ticket, s.jobId, { description: "Shared text", attachmentIds: [] });
  assert.equal((await decideVendorCase(s.token, { requestId: randomUUID(), decision: "accepted", agreedOn: null, reason: null })).status, "recorded");
  await on(["vendor_estimates", "repair_approvals"]);
  try {
    const context = await vendorEstimateContext(s.token);
    assert.ok(context);
    const post = () => postEstimate(new Request("http://127.0.0.1/api/vendor-estimate", { method: "POST", headers: { origin: "http://127.0.0.1", "content-type": "application/json" },
      body: JSON.stringify({ token: s.token, requestId: randomUUID(), expectedHeadId: null, amountMinor: "100", currency: context.currency, minorUnit: context.minorUnit, workScope: "Work", evidence: [] }) }));
    const recorded = async () => (await db.query("SELECT count(*)::int AS n FROM app.b013_estimate_versions WHERE ticket_id=$1", [s.ticket])).rows[0].n;
    for (const [label, company, listed] of notInEffect) {
      await vendorLink(company, listed);
      assert.equal(await vendorEstimateContext(s.token), null, label);
      assert.match((await page(s.token, "estimate")).refused ?? "shown", new RegExp(`NEXT_REDIRECT;.*;/v/${s.token};`), label);
      assert.equal((await post()).status, 403, label);
      assert.equal(await recorded(), 0, label);
    }
    await vendorLink(true, true);
    assert.equal((await page(s.token, "estimate")).refused, null);
    assert.equal((await post()).status, 200);
    assert.equal(await recorded(), 1);
  } finally { await on(["vendor_estimates", "repair_approvals"], false); }
});

test("the document link names a repair by what staff shared, else by its category, never by its title", async () => {
  await vendorLink(true, true);
  await on(["vendor_estimates", "repair_approvals"], false);
  await on(["vendor_documents", "vendor_docs_v3", "brand_v2", "brand_v3"]);
  const profile = (await db.query(`INSERT INTO public.vendor_profiles(org_id,contact_id,vendor_code,kind,display_name,phone_e164,address,qualification_attested_at)
    VALUES($1,$2,'VEN1','individual','Synthetic vendor','+886900000119','Synthetic address',now()) RETURNING id::text`, [ORG_ID, vendor])).rows[0].id;
  await db.query(`INSERT INTO public.vendor_profile_versions(org_id,vendor_profile_id,version,kind,display_name,business_name,representative_name,tax_id,phone_e164,address,qualification_attested_at,seal_file_id)
    SELECT org_id,id,1,kind,display_name,business_name,representative_name,tax_id,phone_e164,address,qualification_attested_at,seal_file_id FROM public.vendor_profiles WHERE id=$1`, [profile]);
  const name = "示範房客", phone = "0900-000-000";
  for (const shared of [true, false]) {
    const s = await sent();
    if (shared) await approveVendorSharing(manager, s.ticket, s.jobId, { description: "浴室漏水\n請先看水管", attachmentIds: [] });
    await db.query("UPDATE public.maintenance_tickets SET title=$2,repair_category='漏水',status='closed',final_cost_minor=280000,currency='TWD',type_fields='{\"pricing\":{\"mode\":\"lump_sum\"}}' WHERE id=$1",
      [s.ticket, `${name} ${phone} 浴室漏水`]);
    const invite = await createVendorDocumentInvite(manager, s.ticket, profile, { kind: "company", name: "Synthetic buyer", address: "Synthetic address", tax_id: "04595257" });
    const token = invite.url.split("/").at(-1)!;
    const post = (body: object) => postDocuments(new Request("http://127.0.0.1/api/vendor-documents", { method: "POST", headers: { origin: "http://127.0.0.1", "content-type": "application/json" }, body: JSON.stringify({ token, ...body }) }));
    for (const [label, company, listed] of [["in effect", true, true], ...notInEffect] as const) {
      await vendorLink(company, listed);
      const words = shared && label === "in effect" ? "浴室漏水 請先看水管" : "漏水";
      const context = await post({ action: "context" }), preview = await post({ action: "preview", kind: "completion_statement", documentDate: new Date().toISOString().slice(0, 10) });
      const answers = [await context.text(), await preview.text(), JSON.stringify(await vendorDocsV3Brand(token))];
      assert.deepEqual([context.status, preview.status], [200, 200], `${label}: ${answers[1]}`);
      assert.deepEqual((JSON.parse(answers[0]) as { items: { name: string }[] }).items.map(item => item.name), [words], label);
      assert.equal((JSON.parse(answers[2]) as { repair: string } | null)?.repair, words, label);
      for (const text of answers) for (const word of [name, phone, "repair_title"]) assert.ok(!text.includes(word), `${label}: ${word}`);
    }
    await vendorLink(true, true);
  }
});

test("a new document takes over an older one's only row under the shared text when it is the repair's own title, and no other row", async () => {
  await vendorLink(true, true);
  await on(["vendor_estimates", "repair_approvals"], false);
  await on(["vendor_documents", "vendor_docs_v3", "brand_v2", "brand_v3"]);
  const profile = (await db.query("SELECT id::text FROM public.vendor_profiles WHERE org_id=$1 AND contact_id=$2", [ORG_ID, vendor])).rows[0].id;
  const today = new Date().toISOString().slice(0, 10), row = "示範房客 0900-000-000 浴室漏水";
  const trade = { name: row, quantity: "1", unit: "式", unit_price_minor: "2800", category: "service" };
  for (const [label, tradeItems, title, kept] of [
    ["one row, the title", undefined, ` ${row.replaceAll(" ", "  ")} `, null], ["one row the vendor entered, the title", [trade], row, null],
    ["one row, not the title", undefined, "other words", [row]],
    ["two rows, one the title", [{ ...trade, unit_price_minor: "1800" }, { ...trade, name: "材料", unit_price_minor: "1000" }], row, [row, "材料"]],
  ] as const) {
    const s = await sent();
    const shareAs = (text: string) => db.query("UPDATE public.repair_vendor_jobs SET shared_description=$2,sharing_approved_at=now(),sharing_approved_by=$3 WHERE id=$1", [s.jobId, text, manager.userId]);
    await approveVendorSharing(manager, s.ticket, s.jobId, { description: row, attachmentIds: [] });
    await db.query("UPDATE public.maintenance_tickets SET title='x',repair_category='漏水',status='closed',final_cost_minor=280000,currency='TWD',type_fields='{\"pricing\":{\"mode\":\"lump_sum\"}}' WHERE id=$1", [s.ticket]);
    const invite = await createVendorDocumentInvite(manager, s.ticket, profile, { kind: "company", name: "Synthetic buyer", address: "Synthetic address", tax_id: "04595257" });
    const token = invite.url.split("/").at(-1)!;
    const post = async (body: object) => {
      const r = await postDocuments(new Request("http://127.0.0.1/api/vendor-documents", { method: "POST", headers: { origin: "http://127.0.0.1", "content-type": "application/json" }, body: JSON.stringify({ token, ...body }) }));
      const text = await r.text(); assert.ok(r.ok, `${label}: ${text}`); return JSON.parse(text);
    };
    const names = async () => ((await post({ action: "context" })) as { items: { name: string }[] }).items.map(item => item.name);
    const stored = async () => (await db.query("SELECT id::text,items,total_minor::text,pdf_sha256 FROM public.vendor_documents WHERE ticket_id=$1 ORDER BY issued_at,id", [s.ticket])).rows;
    await post({ action: "issue", kind: "completion_statement", documentDate: today, idempotencyKey: randomUUID(), ...(tradeItems ? { tradeItems } : {}) });
    const [issued] = await stored();
    await db.query("UPDATE public.maintenance_tickets SET title=$2 WHERE id=$1", [s.ticket, title]);
    await shareAs("浴室漏水");
    assert.deepEqual(await names(), kept ?? ["浴室漏水"], label);
    await vendorLink(false, true);
    assert.deepEqual(await names(), kept ?? ["漏水"], label);
    await vendorLink(true, true);
    await post({ action: "void", documentId: issued.id, reason: "Synthetic reason" });
    assert.deepEqual(await names(), kept ?? ["浴室漏水"], `${label}: void`);
    await post({ action: "reissue", documentId: issued.id, kind: "completion_statement", documentDate: today, idempotencyKey: randomUUID() });
    const after = await stored(), next = after.find(d => d.id !== issued.id)!;
    assert.deepEqual((next.items as { name: string }[]).map(item => item.name), kept ?? ["浴室漏水"], label);
    assert.equal(next.total_minor, issued.total_minor, label);
    assert.deepEqual(after.find(d => d.id === issued.id), issued, `${label}: the older document stays as issued`);
  }
});
