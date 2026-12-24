// A form that doesn't say which text it showed accepts nothing (real action, real PostgreSQL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { cookieName } from "@/lib/cookie-names";
import { SESSION_COOKIE } from "./auth";
import { actionAcceptReconsent } from "./consent-actions";
import { USERS } from "./ids";
import { sessionTokenHash } from "./session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
// The build turns the legal texts into strings; here Node reads them the same way.
createRequire(import.meta.url).extensions[".md"] = (module, file) => { module.exports = { __esModule: true, default: readFileSync(file, "utf8") }; };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client;
const token = randomUUID();
mock.method(nextHeaders, "cookies", async () => ({ get: (name: string) => name === cookieName(SESSION_COOKIE) ? { value: token } : undefined, set: () => {}, delete: () => {} }));
mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/consent" }));
test.before(async () => { clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect(); });
test.after(async () => { await db?.end(); await clone?.cleanup(); mock.restoreAll(); });

test("a page that doesn't say which text it showed: nothing is accepted, and the text is shown again", async () => {
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [randomUUID(), USERS.manager, sessionTokenHash(token)]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),'old','old','reconsent')", [USERS.manager]);
  const accepted = async () => (await db.query("SELECT 1 FROM consents WHERE user_id=$1 AND source='reconsent' AND terms_version<>'old'", [USERS.manager])).rowCount;
  const before = await accepted(), form = new FormData();
  form.set("consent", "on"); form.set("next", "/m");
  const sent = await actionAcceptReconsent(form).then(() => "", (error: { digest?: string }) => error.digest ?? String(error));
  assert.equal(await accepted(), before, "a text the page didn't name was accepted");
  assert.match(sent, /;\/consent\?next=%2Fm&error=terms;/);
});
