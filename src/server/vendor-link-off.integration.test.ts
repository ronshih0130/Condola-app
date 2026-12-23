import "next/dist/server/node-environment-baseline";
import React from "react";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { GET as getPhoto } from "../app/api/vendor-jobs/[token]/photos/[id]/route";
import { decideVendorCase } from "./b105-vendor-case";
import { ORG_ID, USERS } from "./ids";
import { PHOTO_BUCKET, ticketPhotoPath } from "./repair-rules";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { approveVendorSharing, dispatchVendor, loadVendorJob } from "./vendor-repair";

// VEN-01: a vendor reads what staff shared through vendor_link. While that switch is not in effect for the company, every
// open link is the waiting page. Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging). Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, manager: Session, vendor: string, home: { property: string; unit: string; name: string; address: string };
const realFetch = globalThis.fetch, kept = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY, brand: process.env.BRAND_V2 };
const reads: string[] = [], bytes = Uint8Array.of(255, 216, 255, 217);

/** vendor_link: whether the company's own switch is on, and whether the company is on the global list. */
async function vendorLink(company: boolean, listed: boolean) {
  await db.query("INSERT INTO public.platform_settings(key,value) VALUES('vendor_link',$1::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
    [JSON.stringify({ enabled: true, allowed_org_ids: listed ? [ORG_ID] : [] })]);
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object('vendor_link',$2::boolean) WHERE id=$1", [ORG_ID, company]);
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
  process.env.SUPABASE_URL = "https://storage.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = randomBytes(32).toString("hex");
  // Storage answers every request, a signed address too, so a refusal is the server's own.
  globalThis.fetch = async (url, init) => {
    reads.push(String(url));
    return String(url).includes("/object/sign/")
      ? Response.json((JSON.parse(String(init?.body)) as { paths: string[] }).paths.map(path => ({ path, signedURL: `/object/sign/${path}` }))) : new Response(bytes);
  };
  const id = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [id, USERS.manager, randomBytes(32).toString("hex")]);
  manager = { role: "manager", sessionId: id, userId: USERS.manager, kind: "staff", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", name: "", email: "",
    locale: "zh-TW", calendar: "gregorian", leaseId: null };
  for (const flag of ["vendor_job_v3", "tenant_visit"]) await db.query("INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
    [flag, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await db.query("UPDATE public.organizations SET plan_tier='beta',feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID,
    JSON.stringify({ vendor_dispatch: true, vendor_job_v3: true, tenant_visit: true, repair_approvals: false, vendor_estimates: false, vendor_documents: false })]);
  vendor = (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,'Synthetic vendor','+886900000119','plumbing') RETURNING id::text`, [ORG_ID])).rows[0].id;
  home = (await db.query(`SELECT p.id AS property,u.id AS unit,p.name,coalesce(nullif(btrim(p.address_display),''),p.name) AS address FROM public.properties p
    JOIN public.units u ON u.org_id=p.org_id AND u.property_id=p.id WHERE p.org_id=$1 AND p.archived_at IS NULL AND u.archived_at IS NULL ORDER BY p.id,u.id LIMIT 1`, [ORG_ID])).rows[0];
});
test.after(async () => {
  globalThis.fetch = realFetch;
  for (const [name, value] of [["SUPABASE_URL", kept.url], ["SUPABASE_SERVICE_ROLE_KEY", kept.key], ["BRAND_V2", kept.brand]] as const)
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { await db?.end(); } finally { await clone?.cleanup(); }
});

/** A repair of its own words with a tenant's photo and one the vendor added, and the link that was sent for it. */
async function sent() {
  const word = `word${randomUUID().slice(0, 8)}`;
  const ticket = (await db.query(`INSERT INTO public.maintenance_tickets(org_id,property_id,unit_id,ticket_number,title,description,status)
    SELECT $1,$4,$5,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$1),$2,$3,'open' RETURNING id::text`,
  [ORG_ID, `${word} title`, `${word} text`, home.property, home.unit])).rows[0].id as string;
  const { jobId, url } = await dispatchVendor(manager, ticket, { vendorId: vendor, vendorName: "", vendorPhone: "", contactWindow: `${word} window` }, "http://127.0.0.1");
  const photo = async (job: string | null) => {
    const file = randomUUID();
    await db.query("INSERT INTO public.files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes) VALUES($1,$2,$3,$4,$5,'image/jpeg',4)",
      [file, ORG_ID, PHOTO_BUCKET, ticketPhotoPath(ORG_ID, ticket, file, "image/jpeg"), `${word}.jpg`]);
    return (await db.query("INSERT INTO public.ticket_attachments(org_id,ticket_id,file_id,vendor_job_id,phase) VALUES($1,$2,$3,$4,$5) RETURNING id::text",
      [ORG_ID, ticket, file, job, job ? "after" : null])).rows[0].id as string;
  };
  return { word, ticket, jobId, token: new URL(url).pathname.split("/").at(-1)!, photos: [await photo(null), await photo(jobId)] };
}
type Sent = Awaited<ReturnType<typeof sent>>;
async function page(token: string, path: "" | "photos" | "time" | "done" = "") {
  (globalThis as Record<string, unknown>).React ??= React;
  const [{ workAsyncStorage }, { workUnitAsyncStorage }, { RequestCookies }, { RequestCookiesAdapter }, { AppRouterContext }, { renderToReadableStream }] = await Promise.all([
    import("next/dist/server/app-render/work-async-storage.external"), import("next/dist/server/app-render/work-unit-async-storage.external"),
    import("next/dist/server/web/spec-extension/cookies"), import("next/dist/server/web/spec-extension/adapters/request-cookies"),
    import("next/dist/shared/lib/app-router-context.shared-runtime"), import("react-dom/server.edge")]);
  const Page = (path === "photos" ? await import("../app/v/[token]/photos/page") : path === "time" ? await import("../app/v/[token]/time/page")
    : path === "done" ? await import("../app/v/[token]/done/page") : await import("../app/v/[token]/page")).default as (p: unknown) => Promise<React.ReactElement>;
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
