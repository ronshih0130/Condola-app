// MGT-215: what the repair page says after 「儲存修繕紀錄」. The real form action, its address and the real page, in a cloned
// disposable database, with Brand 3.0 on and off. Only the request's cookies are test ones.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { prerenderToNodeStream } from "react-dom/static";
import TicketPage from "../app/m/tickets/[id]/page";
import { actionSaveRepair } from "./actions";
import { buildStoredConsent } from "./consent";
import { query } from "./db";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, place: { id: string; unit: string }, token = "";
const spies: { mock: { restore(): void } }[] = [];
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;
test.before(async () => {
  clone = await cloneTestDatabase();
  runtime.React = React;
  token = randomUUID();
  const consent = buildStoredConsent("signup"), jar = new Map([["condola_session", token], ["condola_org", ORG_ID], ["condola_portal_role", "staff"]]);
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [randomUUID(), USERS.admin, createHash("sha256").update(token).digest("hex")]);
  await query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
    [USERS.admin, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  spies.push(mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set() {}, delete() {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never),
    mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/m/tickets" }) as never));
  place = (await query<{ id: string; unit: string }>(`SELECT p.id::text, u.id::text AS unit FROM properties p JOIN units u ON u.property_id=p.id
    WHERE p.org_id=$1 AND p.archived_at IS NULL AND u.archived_at IS NULL AND p.currency='TWD' ORDER BY p.name LIMIT 1`, [ORG_ID])).rows[0];
  assert.ok(place, "the sample company has a place in TWD");
});
test.after(async () => {
  for (const spy of spies) spy.mock.restore();
  runtime.React = previousReact;
  await clone?.cleanup();
});

async function ticket() {
  return (await query<{ id: string }>(`INSERT INTO maintenance_tickets (org_id, property_id, unit_id, category, title, status, reported_by_user, ticket_number)
    SELECT $1,$2,$3,'plumbing','MGT215','in_progress',$4, coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1 RETURNING id::text`,
    [ORG_ID, place.id, place.unit, USERS.admin])).rows[0].id;
}
/** Presses the button and returns the address the browser is sent to. */
async function press(id: string, values: Record<string, string>) {
  const form = new FormData();
  for (const [name, value] of Object.entries({ ticketId: id, status: "in_progress", finalCost: "3500", costBearer: "owner", ...values })) form.set(name, value);
  try { await actionSaveRepair(form); } catch (error) {
    const [kind, , address] = String((error as { digest?: string }).digest).split(";");
    if (kind === "NEXT_REDIRECT") return address;
    throw error;
  }
  return assert.fail("no redirect");
}
async function open(address: string) {
  const url = new URL(address, "http://127.0.0.1:43124");
  const node = await TicketPage({ params: Promise.resolve({ id: url.pathname.split("/")[3] }), searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) });
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
  const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
  let out = ""; for await (const chunk of prelude) out += chunk.toString();
  out = out.replaceAll("<!-- -->", "");
  const line = /<div class="small" role="status" data-testid="repair-saved">([\s\S]*?)<\/div>/.exec(out);
  assert.ok(line, "the line stands in the form");
  return { out, text: line[1].replace(/<[^>]*>/g, ""), link: /href="([^"]*)"[^>]*data-testid="repair-saved-expense"/.exec(line[1])?.[1] ?? /data-testid="repair-saved-expense"[^>]*href="([^"]*)"/.exec(line[1])?.[1] };
}

for (const brand of [true, false]) test(`the page says what the save did, brand_v3 ${brand}`, async () => {
  await query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('brand_v2',true,'brand_v3',$2::boolean) WHERE id=$1", [ORG_ID, brand]);
  const id = await ticket();
  assert.equal((await open(`/m/tickets/${id}`)).text, "");

  const plain = await press(id, {});
  assert.match(plain, new RegExp(`^/m/tickets/${id}\\?saved=\\d+$`));
  assert.deepEqual([(await open(plain)).text, (await open(plain)).link], ["已儲存。", undefined]);

  // Nobody chosen: refused with the adopted sentence, nothing recorded, and the page does not say it was saved.
  const refused = await press(id, { costBearer: "undecided", postExpense: "on" });
  assert.equal(refused, `/m/tickets/${id}?error=errors.expensePayer`);
  const said = await open(refused);
  assert.equal(said.text, "");
  assert.ok(said.out.includes("請先選擇費用由誰負擔。"));
  assert.equal((await query("SELECT 1 FROM expenses WHERE ticket_id=$1", [id])).rowCount, 0);

  const drafted = await press(id, { postExpense: "on" });
  const expense = (await query<{ id: string; status: string }>("SELECT id::text, status::text FROM expenses WHERE ticket_id=$1", [id])).rows;
  assert.deepEqual(expense.map(row => row.status), ["draft"]);
  assert.ok(drafted.endsWith(`&expense=${expense[0].id}`));
  const page = await open(drafted);
  assert.equal(page.text, "已儲存，並建立一筆 NT$3,500 的支出草稿。 查看支出");
  assert.equal(page.link, `/m/expenses/${expense[0].id}`);

  // The next save makes no second draft and says only that it was saved; another address names no expense of its own.
  assert.equal((await open(await press(id, { postExpense: "on" }))).text, "已儲存。");
  assert.equal((await open(`/m/tickets/${id}?saved=1&expense=${randomUUID()}`)).text, "已儲存。");
  assert.equal((await open(`/m/tickets/${await ticket()}?saved=1&expense=${expense[0].id}`)).text, "已儲存。");
});

test("MGT-215-AC4: the box is offered, unticked, only while the repair has no expense; two presses make one draft", async () => {
  const box = (out: string) => /<input[^>]*data-testid="repair-post-expense"[^>]*>/.exec(out)?.[0] ?? null;
  const drafts = async (id: string) => (await query<{ status: string; amount: string; payer: string }>(
    "SELECT status::text, amount_minor::text AS amount, bill_to::text AS payer FROM expenses WHERE ticket_id=$1", [id])).rows;
  const id = await ticket();
  // Saved without the box, as in the walk: the cost is stored, and the page opens without a tick.
  await press(id, { status: "closed", finalCost: "1200" });
  const stored = (await open(`/m/tickets/${id}`)).out;
  assert.match(box(stored)!, /^(?!.*checked)/);
  assert.match(stored, /<div class="tiny muted" role="status" data-testid="repair-expense-hint"><\/div>/);
  assert.deepEqual(await drafts(id), []);

  // What the form sends once the box has ticked itself, from two presses at the same time.
  const sent = { status: "closed", finalCost: "1200", postExpense: "on" };
  await Promise.all([press(id, sent), press(id, sent)]);
  assert.deepEqual(await drafts(id), [{ status: "draft", amount: "120000", payer: "owner" }]);
  await press(id, { ...sent, finalCost: "1300" });
  assert.deepEqual(await drafts(id), [{ status: "draft", amount: "120000", payer: "owner" }]);

  const linked = (await open(`/m/tickets/${id}`)).out;
  assert.equal(box(linked), null);
  assert.match(linked, /data-testid="repair-expense-linked"/);
  await query("UPDATE expenses SET status='void' WHERE ticket_id=$1", [id]);
  assert.match(box((await open(`/m/tickets/${id}`)).out)!, /^(?!.*checked)/);
});
