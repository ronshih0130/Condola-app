// A repair's history shows the company's calendar day. Until 08:00 in Taiwan a line written that day used to carry the day before.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RepairThread } from "../components/repair-thread";
import { makeT } from "../i18n";
import { query, withClient } from "./db";
import { createTicket } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { ticketDetail } from "./queries";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;
test.before(async () => { clone = await cloneTestDatabase(); runtime.React = React; });
test.after(async () => { runtime.React = previousReact; await clone?.cleanup(); });

async function session(userId: string, kind: "staff" | "tenant", role: Session["role"]): Promise<Session> {
  return { userId, sessionId: await withClient(client => insertTestAuthSession(client, userId)), orgId: ORG_ID, liveOrgId: ORG_ID, kind, role, environment: "live",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "synthetic@example.test", name: "Synthetic" };
}

test("a repair's history shows the day of the company's time zone, for the tenant and for staff", async () => {
  const tenant = await session(USERS.tenant2, "tenant", null), admin = await session(USERS.admin, "staff", "admin");
  const lease = (await query<{ id: string }>(`SELECT l.id::text FROM leases l JOIN lease_parties lp ON lp.lease_id=l.id JOIN contacts c ON c.id=lp.contact_id
    WHERE c.user_id=$1 AND l.org_id=$2 AND l.status='active' ORDER BY l.created_at LIMIT 1`, [tenant.userId, ORG_ID])).rows[0].id;
  const ticket = await createTicket(tenant, { leaseId: lease, category: "plumbing", title: "Synthetic repair", description: "Synthetic leak" });
  const lines: [at: string, body: string][] = [["2026-12-23T15:59:00Z", "late evening"], ["2026-12-23T16:00:00Z", "midnight"], ["2026-12-23T23:30:00Z", "early morning"], ["2026-12-24T00:30:00Z", "after eight"]];
  for (const [at, body] of lines) await query("INSERT INTO ticket_comments(id,org_id,ticket_id,author_user_id,body,is_internal,created_at) VALUES($1,$2,$3,$4,$5,false,$6)",
    [randomUUID(), ORG_ID, ticket, tenant.userId, body, at]);

  const days = async (zone: string, viewer: Session) => {
    await query("UPDATE organizations SET timezone=$2 WHERE id=$1", [ORG_ID, zone]);
    const detail = (await ticketDetail(viewer, ticket))!;
    const html = renderToStaticMarkup(<RepairThread ticketId={ticket} comments={detail.comments} photos={[]} t={makeT("zh-TW")} locale="zh-TW" calendar="gregorian"
      canComment={false} canUpload={false} canViewPhotos allowInternal={false} returnTo={viewer.kind === "staff" ? "staff" : "tenant"} />);
    const shown = html.split("<li ").slice(1);
    return lines.map(([, body]) => shown.find(line => line.includes(`>${body}<`))?.match(/2026年12月(\d+)日/)?.[1]);
  };
  for (const viewer of [tenant, admin]) {
    assert.deepEqual(await days("Asia/Taipei", viewer), ["23", "24", "24", "24"], `${viewer.kind}: Taipei`);
    assert.deepEqual(await days("America/Los_Angeles", viewer), ["23", "23", "23", "23"], `${viewer.kind}: a company elsewhere`);
  }
});
