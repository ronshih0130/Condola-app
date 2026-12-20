import assert from "node:assert/strict";
import test from "node:test";
import { notificationPreferenceRequest, parsePreferencePatch } from "./notification-preferences";

const url = "https://example.invalid/api/notifications/preferences";
const request = (body: unknown, origin = "https://example.invalid") => new Request(url, {
  method: "PATCH", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
});

test("PLT-55 default ON, all four pairs and idempotent PATCH", async () => {
  let prefs = { handoffAction: true, handoffResult: true };
  let changes = 0;
  const deps = {
    admit: async () => ({ hash: "synthetic", orgId: "synthetic", persona: "tenant" as const }),
    read: async () => prefs,
    patch: async (_identity: unknown, patch: Partial<typeof prefs>) => {
      const next = { ...prefs, ...patch };
      if (JSON.stringify(next) !== JSON.stringify(prefs)) changes++;
      return prefs = next;
    },
  };
  assert.deepEqual(await (await notificationPreferenceRequest(new Request(url), "GET", deps)).json(), prefs);
  for (const [handoffAction, handoffResult] of [[false,true],[false,false],[true,false],[true,true]]) {
    const pair = { handoffAction, handoffResult };
    assert.deepEqual(await (await notificationPreferenceRequest(request(pair), "PATCH", deps)).json(), pair);
    assert.deepEqual(await (await notificationPreferenceRequest(request(pair), "PATCH", deps)).json(), pair);
  }
  assert.equal(changes, 4);
});

test("PLT-55 bad token, cross-origin and injected identity are denied", async () => {
  const deps = { admit: async () => null, read: async () => assert.fail("read"), patch: async () => assert.fail("write") };
  assert.equal((await notificationPreferenceRequest(request({ handoffAction: false }), "PATCH", deps)).status, 404);
  assert.equal((await notificationPreferenceRequest(request({ handoffAction: false }, "https://other.invalid"), "PATCH",
    { ...deps, admit: async () => assert.fail("admission") })).status, 404);
  for (const key of ["orgId", "persona", "contactId", "principalId", "token"]) {
    assert.equal(parsePreferencePatch({ handoffAction: false, [key]: "synthetic" }), null);
  }
  for (const value of [null, {}, [], { handoffResult: null }, { handoffAction: "false" }]) assert.equal(parsePreferencePatch(value), null);
});

test("PLT-55 dual tenant/owner: stale tenant page cannot write selected owner preferences", async () => {
  const stale = new Request(url, {
    method: "PATCH",
    headers: { origin: "https://example.invalid", "content-type": "application/json",
      cookie: "condola_portal_role=owner; condola_org=org-a", "x-notification-persona": "tenant", "x-notification-org": "org-a" },
    body: JSON.stringify({ handoffAction: false }),
  });
  // Admission has resolved the dual-role account's selected owner identity.
  const deps = {
    admit: async () => ({ hash: "synthetic", orgId: "org-a", persona: "owner" as const }),
    read: async () => assert.fail("read"), patch: async () => assert.fail("write"),
  };
  assert.equal((await notificationPreferenceRequest(stale, "PATCH", deps)).status, 404);
  const wrongOrg = new Request(url, { method: "PATCH", headers: { ...Object.fromEntries(stale.headers),
    "x-notification-persona": "owner", "x-notification-org": "org-b" }, body: JSON.stringify({ handoffAction: false }) });
  assert.equal((await notificationPreferenceRequest(wrongOrg, "PATCH", deps)).status, 404);
});
