import assert from "node:assert/strict";
import test from "node:test";
import { buildLiffFlowPath, buildLiffHandoffUrl, buildLiffUrl, parseLiffSelectors } from "./liff-url";
import { rentPushLiffUrl } from "./rent-pushes";
import { repairLiffLink } from "./repair-push";
import { handoffLiffUrl } from "./handoff-pushes";
const org = "00000000-0000-4000-8000-000000000001", id = "1234567890-Shared", handle = "a".repeat(43);
test("PLT-59 A1 bare LIFF URL uses the configured ID with no selectors or handoff", () => {
 assert.equal(buildLiffUrl({ liffId: id }), `https://liff.line.me/${id}`);
 assert.throws(() => buildLiffUrl({ liffId: "" }), /invalid_request/);
});
test("PLT-34-AC4 all producer personas use one ID with an explicit portal", () => {
 for (const portal of ["tenant", "owner", "vendor"] as const) {
  const next = portal === "tenant" ? "/t" : portal === "owner" ? "/o/statements" : `/v/${handle}`;
  const link = buildLiffUrl({ liffId: id, portal, orgId: org, next });
  const url = new URL(link); assert.equal(url.pathname, `/${id}`);
  assert.deepEqual(parseLiffSelectors(url.search), { kind: "portal", portal, org, next });
 }
 assert.equal(new URL(rentPushLiffUrl(id, org, "unified")).searchParams.get("portal"), "tenant");
 for (const portal of ["tenant", "owner"] as const) assert.equal(new URL(repairLiffLink(id, org, portal, "unified")).searchParams.get("portal"), portal);
 assert.equal(new URL(handoffLiffUrl(id, org, "/o/statements", "owner", "unified")).searchParams.get("portal"), "owner");
});
test("PLT-34-AC4 nested payment destinations survive exactly one query encoding", () => {
 const next = `/t/pay?lease=${org}&payment=${org}&month=2026-11`;
 const url = new URL(buildLiffUrl({ liffId: id, portal: "tenant", orgId: org, next }));
 assert.equal(url.searchParams.get("next"), next); assert.equal(parseLiffSelectors(url.search).kind, "portal");
});
test("PLT-34-AC4 explicit malformed selectors never become bare discovery", () => {
 assert.deepEqual(parseLiffSelectors(""), { kind: "bare" });
 for (const query of ["?portal=", "?portal=staff", "?portal=tenant&portal=owner", `?org=${org}`, "?next=/t", "?flow=x", "?wat=x", "?liff.state=%3Fportal%3Dtenant",
  `?portal=tenant&org=${org}&flow=${handle}`, `?portal=vendor&org=${org}&mode=manage`, `?portal=tenant&org=${org}&mode=other`]) assert.throws(() => parseLiffSelectors(query), query);
 // Spec-Change: PLT-74-AC9, owners have the LINE settings too.
 for (const portal of ["tenant", "owner"]) assert.equal(parseLiffSelectors(`?portal=${portal}&org=${org}&mode=manage`).kind, "portal");
});
test("PLT-34-AC4 next rejects cross-portal, absolute, encoded and ambiguous redirects", () => {
 for (const next of ["https://evil.test/", "//evil.test/", "/\\evil", "/t#x", "/t\r\nLocation:x", "/o/statements", "/t/../o", "/%74", "/%252ft", "/t?next=https://evil.test", `/v/${handle}`]) {
  assert.throws(() => buildLiffUrl({ liffId: id, portal: "tenant", orgId: org, next }), next);
 }
 for (const next of ["/vendor-account?next=//evil", `/v/${handle}?x=1`, `/v/${handle} `]) assert.throws(() => buildLiffUrl({ liffId: id, portal: "vendor", orgId: org, next }));
});
test("PLT-34-AC4 flow continuations stay persona-bound; legacy URLs remain valid", () => {
 for (const [persona, prefix] of [["tenant", "t"], ["owner", "o"], ["vendor", "v"]] as const) {
  assert.equal(buildLiffFlowPath(persona, handle), `/liff?portal=${persona}&flow=${handle}`);
  assert.equal(buildLiffFlowPath(persona, handle, "legacy"), `/${prefix}/liff?flow=${handle}`);
  assert.deepEqual(parseLiffSelectors(`?org=${org}`, persona), { kind: "portal", portal: persona, org });
  assert.throws(() => parseLiffSelectors(`?portal=staff&org=${org}`, persona));
 }
 assert.throws(() => parseLiffSelectors(`?portal=owner&org=${org}`, "tenant"));
});

test("PLT-34-AC4 vendor job client accepts canonical and legacy opaque continuations only", async () => {
 const { continueInLine } = await import("../../app/v/[token]/continue-in-line");
 for (const [url, accepted] of [[`/liff?portal=vendor&flow=${handle}`, true], [`/v/liff?flow=${handle}`, true], [`/liff?portal=tenant&flow=${handle}`, false], [`//evil.test/liff?portal=vendor&flow=${handle}`, false], [`/liff?portal=vendor&flow=${handle}&next=//evil`, false]] as const) {
  const navigations: string[] = [];
  const ok = await continueInLine(handle, { fetch: async path => ({ ok: true, json: async () => path === "/v/liff" ? { csrf: "proof" } : { liffUrl: url } }), navigate: path => navigations.push(path) });
  assert.equal(ok, accepted); assert.deepEqual(navigations, accepted ? [url] : []);
 }
});

test("PLT-59 re-entry ignores exactly the LINE redirect keys, even selector-shaped values", () => {
 const keys = ["code", "state", "liffClientId", "liffRedirectUri", "error", "error_description", "friendship_status_changed"];
 for (const key of keys) {
  const provider = new URLSearchParams([[key, "portal=owner&org=" + org], [key, "/t"]]);
  assert.deepEqual(parseLiffSelectors("?" + provider), { kind: "bare" });
  assert.deepEqual(parseLiffSelectors(`?portal=tenant&org=${org}&${provider}`), { kind: "portal", portal: "tenant", org });
 }
 for (const key of ["Code", "stateExtra", "errorDescription", "unknown"]) assert.throws(() => parseLiffSelectors("?" + key + "=x"), /invalid_request/);
 assert.throws(() => parseLiffSelectors("?code=x&liff.state=x"), /invalid_request/);
});

test("PLT-59 persona-only entry is distinct from explicit org and flow selectors", () => {
 for (const portal of ["tenant", "owner", "vendor"] as const) {
  assert.deepEqual(parseLiffSelectors("?portal=" + portal), { kind: "persona", portal });
  assert.deepEqual(parseLiffSelectors("", portal), { kind: "persona", portal });
  for (const extra of ["&org=", "&next=/t", "&mode=manage", "&flow="]) assert.throws(() => parseLiffSelectors("?portal=" + portal + extra), /invalid_request/);
 }
});

const fixedTenantPages = ["/t/pay", "/t/pay?report=1", "/t/messages"];
test("fixed tenant pages round-trip with or without a company", () => {
 for (const next of fixedTenantPages) {
  const explicit = new URL(buildLiffUrl({ liffId: id, portal: "tenant", orgId: org, next }));
  const discovery = new URL(buildLiffUrl({ liffId: id, portal: "tenant", next }));
  assert.equal(explicit.searchParams.get("next"), next);
  assert.equal(discovery.searchParams.has("org"), false);
  assert.equal(discovery.searchParams.get("next"), next);
  assert.deepEqual(parseLiffSelectors(explicit.search), { kind: "portal", portal: "tenant", org, next });
  assert.deepEqual(parseLiffSelectors(discovery.search), { kind: "persona", portal: "tenant", next });
 }
 assert.deepEqual(parseLiffSelectors("?portal=tenant"), { kind: "persona", portal: "tenant" });
});

test("fixed tenant pages accept only exact destinations and the tenant persona", () => {
 const nearMisses = ["/t/pay/", "/T/pay", "/t/pay?report=0", "/t/pay?report=1&x=1", "/t/pay?x=1&report=1", "/t/pay?report=1#a",
  "/t/pay?", "//t/pay", "/t/pay%3Freport=1", "/t/pay?report=%31", "/t/pay?Report=1", "/t/pay?report=1&report=1", "/t/messages?error=x",
  "/t/messages/1", "/t/repairs", "https://local.test/t/pay", "/t/pay\n"];
 for (const orgId of [org, undefined]) {
  for (const [portal, paths] of [["tenant", nearMisses], ["owner", fixedTenantPages], ["vendor", fixedTenantPages]] as const) {
   for (const next of paths) {
    const query = new URLSearchParams({ portal, ...(orgId ? { org: orgId } : {}), next });
    const input = { liffId: id, portal, ...(orgId ? { orgId } : {}), next } as Parameters<typeof buildLiffUrl>[0];
    assert.throws(() => parseLiffSelectors("?" + query), /invalid_request/, query.toString());
    assert.throws(() => buildLiffUrl(input), /invalid_request/, query.toString());
   }
  }
 }
});

test("company discovery keeps other destinations and mixed selectors out", () => {
 for (const next of ["/t", "/t/helper", "/t/repair?new=helper", "/t/repair?view=list", `/t/repair/new?group=${org}`,
  `/t/pay?lease=${org}&payment=${org}`, `/t/pay?lease=${org}&payment=${org}&month=2026-11`, `/t/pay?lease=${org}&via=n&invoice=${org}`]) {
  const explicit = new URL(buildLiffUrl({ liffId: id, portal: "tenant", orgId: org, next }));
  assert.deepEqual(parseLiffSelectors(explicit.search), { kind: "portal", portal: "tenant", org, next });
  assert.throws(() => buildLiffUrl({ liffId: id, portal: "tenant", next }), /invalid_request/);
  assert.throws(() => parseLiffSelectors("?" + new URLSearchParams({ portal: "tenant", next })), /invalid_request/);
 }
 for (const next of fixedTenantPages) {
  const param = "next=" + encodeURIComponent(next);
  for (const query of [`?${param}`, `?org=${org}&${param}`, `?portal=tenant&org=&${param}`, `?portal=tenant&${param}&mode=manage`,
   `?portal=tenant&${param}&flow=${handle}`, `?portal=tenant&${param}&handoff=${handle}`, `?portal=tenant&${param}&${param}`])
   assert.throws(() => parseLiffSelectors(query), /invalid_request/, query);
  assert.throws(() => parseLiffSelectors(`?${param}`, "tenant"), /invalid_request/);
  assert.throws(() => buildLiffUrl({ liffId: id, portal: "tenant", next, mode: "legacy" } as Parameters<typeof buildLiffUrl>[0]), /invalid_request/);
 }
});

test("PLT-59 handoff selector is exclusive and retains only exact LINE redirect keys", () => {
 const query = new URL(buildLiffHandoffUrl(id, handle)).search;
 assert.deepEqual(parseLiffSelectors(query + "&code=fixture&state=fixture"), { kind: "handoff", handoff: handle });
 for (const extra of ["portal=tenant", "org=" + org, "next=/t", "mode=manage", "flow=" + handle, "handoff=" + handle, "liff.state=opaque", "unknown=x"])
  assert.throws(() => parseLiffSelectors(query + "&" + extra), /invalid_request/);
 assert.throws(() => parseLiffSelectors(query, "tenant"), /invalid_request/);
});

test("PLT-59 handoff migration only adds private table and index, no new SQL functions/RPC", async () => {
 const { readFileSync } = await import("node:fs");
 const sql = readFileSync("supabase/migrations/20261218090000_plt59_liff_handoff.sql", "utf8");
 assert.match(sql, /code_hash text PRIMARY KEY/);
 assert.match(sql, /FOREIGN KEY \(org_id,invitation_id\) REFERENCES public.invitations\(org_id,id\)/);
 assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
 assert.match(sql, /REVOKE ALL.*PUBLIC,anon,authenticated/);
 assert.match(sql, /GRANT SELECT,INSERT,UPDATE,DELETE.*service_role/);
 assert.doesNotMatch(sql, /CREATE\s+(?:OR REPLACE\s+)?FUNCTION|SECURITY DEFINER|CREATE POLICY/i);
});

test("PLT-59 handoff hash is domain separated and requires the existing secret length", async () => {
 const { handoffHash } = await import("./invite-handoff");
 const { randomBytes, createHmac } = await import("node:crypto");
 const previous = process.env.ESIGN_EMAIL_SECRET;
 try {
  delete process.env.ESIGN_EMAIL_SECRET;
  assert.throws(() => handoffHash(handle), /line_unavailable/);
  process.env.ESIGN_EMAIL_SECRET = randomBytes(32).toString("hex");
  const hash = handoffHash(handle);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hash === createHmac("sha256", process.env.ESIGN_EMAIL_SECRET).update(handle).digest("hex"), false);
  assert.equal(hash === handoffHash(handle), true);
 } finally { if (previous === undefined) delete process.env.ESIGN_EMAIL_SECRET; else process.env.ESIGN_EMAIL_SECRET = previous; }
});
