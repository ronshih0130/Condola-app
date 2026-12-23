import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { asApiRole } from "./esign/line-source-guard.test";
import { cloneTestDatabase } from "./test-database-clone";
import { phoneInvitation, seedPhoneTenant } from "./test-phone-tenant";
import { resetAndSeed } from "./seed";
import { preparePhoneLogin, randomProof } from "./line/login-link";
import { createLineHandlers } from "./line/login-routes";
import { lineHash } from "./line/login-token";
import { openPhoneAttempt, openPhoneReturn, phoneCookieNames, phoneSlot } from "./line/phone-return";
import { ORG2_ID } from "./ids";

test("PLT-75 AC7 sealed invitation transfers once, independently of browser admission", async t => {
 const previous = { ...process.env };
 const clone = await cloneTestDatabase();
 const db = new Client({ connectionString: clone.url });
 t.after(async () => {
  await db.end();
  await clone.cleanup();
  for (const k of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "ESIGN_EMAIL_SECRET", "LINE_PLATFORM_ENABLED"]) {
   if (previous[k] === undefined) delete process.env[k]; else process.env[k] = previous[k];
  }
 });
 await db.connect();
 process.env.DEMO_MODE = "true";
 process.env.ID_DOC_ENCRYPTION_KEY = lineHash(randomProof());
 process.env.ESIGN_EMAIL_SECRET = randomProof();
 await resetAndSeed();
 process.env.DEMO_MODE = "false";
 process.env.LINE_PLATFORM_ENABLED = "true";
 const { contact, lease } = await seedPhoneTenant(db);
 const { id, token } = await phoneInvitation(db, contact, lease);
 const origin = "https://example.test";
 let exchanges = 0;
 const { callback } = createLineHandlers({ exchangeCode: async () => { exchanges++; throw Error(); } });
 async function start() {
  const proof = { browser: randomProof(), csrf: randomProof() };
  const p = await preparePhoneLogin(token, proof, origin, false);
  const slot = phoneSlot(p.state), hash = lineHash(p.flow);
  const row = async () => (await db.query("SELECT return_seal,attempts,verified_hash,consumed_at FROM app.b033_line_flows WHERE flow_hash=$1", [hash])).rows[0];
  const url = new URL("/api/line/login/callback", origin);
  url.search = new URLSearchParams({ state: p.state, code: randomProof() }).toString();
  const get = (headers: Record<string, string> = {}) => callback(new Request(url, { headers: { accept: "text/html", ...headers } }));
  const names = phoneCookieNames(slot);
  const own = Object.entries({ [names.browser]: proof.browser, [names.csrf]: proof.csrf, [names.flow]: p.flow,
   [names.pkce]: p.verifier, [names.recovery]: p.recovery }).map(pair => pair.join("=")).join("; ");
  const denied = async () => {
   const r = await get();
   assert.equal(r.status, 303);
   assert.ok(r.headers.get("location") === origin + "/accept/line-return" && !r.headers.has("set-cookie"));
  };
  return { hash, row, get, denied, slot, own };
 }
 const first = await start();
 const sealed = (await first.row()).return_seal;
 assert.ok(typeof sealed === "string" && !sealed.includes(token) && openPhoneAttempt(first.slot, sealed) === token);
 assert.ok(openPhoneReturn(first.slot, sealed) === null);
 for (const role of ["anon", "authenticated", "service_role"] as const) {
  await db.query("BEGIN");
  try {
   await asApiRole(db, role);
   const read = db.query("SELECT return_seal FROM app.b033_line_flows WHERE flow_hash=$1", [first.hash]);
   if (role === "service_role") assert.ok((await read).rows[0]?.return_seal === sealed);
   else await assert.rejects(read, { code: "42501" });
  } finally { await db.query("ROLLBACK"); }
 }
 await assert.rejects(db.query("UPDATE app.b033_line_flows SET return_seal=repeat('x',161) WHERE flow_hash=$1", [first.hash]), { code: "23514" });
 for (const [name, value] of [["accept", "*/*"], ["sec-fetch-dest", "iframe"], ["sec-purpose", "prefetch"]]) {
  const r = await first.get({ [name]: value });
  assert.ok(r.headers.get("location") === origin + "/accept/line-return" && !r.headers.has("set-cookie"));
 }
 const untouched = await first.row();
 assert.ok(untouched.return_seal === sealed && !untouched.consumed_at);
 const pair = await Promise.all([first.get(), first.get()]);
 assert.equal(pair.filter(r => r.headers.get("location") === origin + "/accept/line-" + first.slot + "?line=again").length, 1);
 assert.equal(pair.filter(r => r.headers.get("location") === origin + "/accept/line-return").length, 1);
 const cookies = pair.flatMap(r => r.headers.getSetCookie());
 assert.equal(cookies.length, 1);
 assert.ok(openPhoneReturn(first.slot, cookies[0].split(";")[0].split("=")[1])?.token === token);
 const after = await first.row();
 // Spec-Change: 20-build/specs/B-033.md:25 — one attempt at a time: the earlier one closes when the invitation continues in another window.
 assert.ok(after.return_seal === null && after.attempts === 0 && after.consumed_at && !after.verified_hash);
 await first.denied();
 const again = await first.get({ cookie: cookies[0].split(";")[0] });
 assert.equal(again.headers.get("location"), origin + "/accept/line-" + first.slot + "?line=again");
 // The window that started it shows its invitation again.
 const refused = await first.get({ cookie: first.own });
 assert.equal(refused.headers.get("location"), origin + "/accept/line-" + first.slot);
 assert.deepEqual(await first.row(), after);
 assert.equal(exchanges, 0);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.plt59_liff_handoffs WHERE invitation_id=$1", [id])).rows[0].n, 1);
 for (const update of ["expires_at=now()-interval '1 minute'", "consumed_at=now()", "verified_hash=nonce_hash,verified_at=now()", "return_seal=NULL"]) {
  const attempt = await start();
  await db.query("UPDATE app.b033_line_flows SET " + update + " WHERE flow_hash=$1", [attempt.hash]);
  await attempt.denied();
  if (!update.startsWith("expires_at")) assert.ok((await attempt.row()).return_seal === null);
 }
 const foreign = await start();
 const changed = await db.query(`UPDATE app.b033_line_flows SET org_id=$1,contact_id=c.id
  FROM (SELECT id FROM contacts WHERE org_id=$1 LIMIT 1) c WHERE flow_hash=$2`, [ORG2_ID, foreign.hash]);
 assert.equal(changed.rowCount, 1);
 await foreign.denied();
 const swapped = await start();
 await db.query("UPDATE app.b033_line_flows SET return_seal=$1 WHERE flow_hash=$2", [sealed, swapped.hash]);
 await swapped.denied();
 const voided = await start();
 await db.query("UPDATE invitations SET status='revoked' WHERE id=$1", [id]);
 await voided.denied();
 assert.ok((await voided.row()).return_seal === null);
 assert.equal(exchanges, 0);
});
