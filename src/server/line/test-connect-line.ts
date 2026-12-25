import assert from "node:assert/strict";
import type { Client } from "pg";
import { cookieName, SESSION_COOKIE } from "../../lib/cookie-names";
import { createSessionOn } from "../auth";
import { DEMO_PASSWORD } from "../demo-password";
import { randomProof } from "./login-link";
import { LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, type createLineHandlers } from "./login-routes";

/** Set-up only: a person of the demo data signs in with the password and connects LINE to one contact, the way the app offers it. */
export async function connectLine(db: Client, handlers: Pick<ReturnType<typeof createLineHandlers>, "flows" | "bind" | "reauth">,
 who: { user: string; org: string; contact: string; idToken: string; persona?: "tenant" | "owner"; password?: string }) {
 const browser = randomProof(), csrf = randomProof(), persona = who.persona ?? "tenant", origin = "https://app.condola.app";
 const token = await createSessionOn(db, who.user, false, { ua: "local-test", ip: null });
 const call = async (handler: (request: Request) => Promise<Response>, path: string, body: Record<string, unknown>) => {
  const response = await handler(new Request(origin + path, { method: "POST", body: JSON.stringify({ csrf, ...body }), headers: { "Content-Type": "application/json", Origin: origin,
   Cookie: `${cookieName(LINE_BROWSER_COOKIE)}=${browser}; ${cookieName(LINE_CSRF_COOKIE)}=${csrf}; ${cookieName(SESSION_COOKIE)}=${token}` } }));
  assert.ok(response.ok, await response.clone().text());
  return response.json() as Promise<Record<string, string>>;
 };
 await call(handlers.reauth, "/api/line/reauth", { orgId: who.org, persona, password: who.password ?? DEMO_PASSWORD });
 const { flow } = await call(handlers.flows, "/api/line/flows", { purpose: "bind", orgId: who.org, contactId: who.contact, persona });
 const { linkId } = await call(handlers.bind, "/api/line/bind", { flow, idToken: who.idToken, consentTextKey: "line.binding.v1" });
 return { linkId, token };
}
