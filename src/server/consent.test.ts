import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CONSENT_GATE_MIN_VERSION,
  CONSENT_WRITE_SQL,
  buildStoredConsent,
  appendConsentOn,
  consentAdminBody,
  consentCoversCurrent,
  deliverConsent,
  effectiveConsent,
  parseAppConsent,
  type ConsentRepository,
  type StoredConsent,
} from "./consent";
import { consentGateTarget, entryConsentRedirect, passConsentGate, teamInviteBlocked } from "./consent-gate";
import { resolveEntryLocationForNotifications } from "./notification-entry-location";
import { PRIVACY_VERSION, TERMS_VERSION } from "./legal-versions";
import { createFirm } from "./signup";

const userOnly = {
  terms_accepted_at: "2026-10-25T00:00:00.000Z",
  terms_version: TERMS_VERSION,
  privacy_version: PRIVACY_VERSION,
};

function memoryRepo(initial: StoredConsent | null) {
  let current = initial;
  const writes: StoredConsent[] = [];
  const repo: ConsentRepository = {
    async read() {
      return current;
    },
    async write(_userId, record) {
      writes.push(record);
      current = record;
    },
  };
  return { writes, repo };
}

test("app_metadata consent accepts current versions and dates at or after the gate baseline", () => {
  const current = buildStoredConsent("signup", new Date("2026-10-25T07:00:00.000Z"));
  assert.equal(current.accepted_at, "2026-10-25T07:00:00.000Z");
  assert.equal(current.terms_version, TERMS_VERSION);
  assert.equal(current.privacy_version, PRIVACY_VERSION);
  assert.equal(consentCoversCurrent(current), true);
  assert.equal(consentCoversCurrent({ ...current, terms_version: "2026-01-01" }), false);
  assert.equal(consentCoversCurrent({ ...current, privacy_version: "2026-10-21" }), false);
  assert.equal(consentCoversCurrent({ ...current, terms_version: "2026-12-01", privacy_version: "2026-12-01" }), true);
  assert.equal(consentCoversCurrent(null), false);
  assert.equal(parseAppConsent({ consent: { ...current, accepted_at: "not-a-date" } }), null);
  assert.equal(parseAppConsent({ consent: { ...current, source: "client" } }), null);
  assert.deepEqual(parseAppConsent({ provider: "email", consent: current }), current);
});

test("baseline and current privacy consent pass without writes", async () => {
  assert.equal(CONSENT_GATE_MIN_VERSION, "2026-10-22");
  const current = buildStoredConsent("signup");
  assert.equal(current.privacy_version, PRIVACY_VERSION);
  assert.equal(current.terms_version, "2026-10-22");
  for (const privacy_version of ["2026-10-22", "2026-10-27", PRIVACY_VERSION]) {
    const record = { ...current, privacy_version };
    const bucket = memoryRepo(record);
    assert.equal(consentCoversCurrent(record), true);
    assert.equal(consentGateTarget(record, "reconsent", "/m"), null);
    assert.deepEqual(await passConsentGate("user-1", "reconsent", false, bucket.repo), {
      ok: true,
      recorded: false,
    });
    assert.equal(bucket.writes.length, 0);
  }
});

test("PLT-06 v2.1 still covers individual staff and portal access without rewriting evidence", async () => {
  const previous = { ...buildStoredConsent("signup"), privacy_version: "2026-10-29" };
  const bucket = memoryRepo(previous);
  for (const variant of ["reconsent", "portal"] as const) {
    assert.equal(consentGateTarget(previous, variant, "/auth/continue"), null);
    assert.deepEqual(await passConsentGate("user-1", variant, true, bucket.repo), { ok: true, recorded: false });
  }
  assert.deepEqual(bucket.writes, []);
});

test("invalid or missing privacy consent blocks until a fresh consent is recorded", async () => {
  const current = buildStoredConsent("signup");
  const { privacy_version, ...withoutPrivacy } = current;
  const records = [
    ...["2026-10-21", "old", "2026-02-30", "2026-1-01"].map((value) => ({
      ...current,
      privacy_version: value,
    })),
    null,
    withoutPrivacy as StoredConsent,
  ];
  for (const record of records) {
    const bucket = memoryRepo(record);
    assert.equal(consentCoversCurrent(record), false);
    assert.match(consentGateTarget(record, "reconsent", "/m")!, /^\/consent\?next=/);
    assert.deepEqual(await passConsentGate("user-1", "reconsent", false, bucket.repo), {
      ok: false,
      error: "consent",
    });
    assert.equal(bucket.writes.length, 0);
  }
  const missing = memoryRepo(null);
  assert.deepEqual(await passConsentGate("user-1", "reconsent", true, missing.repo), {
    ok: true, recorded: true,
  });
  assert.equal(missing.writes.length, 1);
  assert.equal(missing.writes[0].privacy_version, PRIVACY_VERSION);
});

test("user_metadata-only consent counts as missing", async () => {
  assert.equal(effectiveConsent({}, userOnly), null);
  assert.equal(effectiveConsent(null, userOnly), null);
  const current = buildStoredConsent("signup", new Date("2026-10-25T07:00:00.000Z"));
  assert.deepEqual(effectiveConsent({ consent: current }, userOnly), current);
  const gate = await passConsentGate("user-1", "reconsent", false, {
    async read() {
      return effectiveConsent({}, userOnly);
    },
    async write() {
      throw new Error("should not write");
    },
  });
  assert.deepEqual(gate, { ok: false, error: "consent" });
});

test("the service-role write sends app_metadata and keeps user_metadata compatible", async () => {
  const record = buildStoredConsent("reconsent", new Date("2026-10-25T08:00:00.000Z"));
  let url = "";
  let auth = "";
  let body = "";
  const via = await deliverConsent("user-1", record, {
    admin: { url: "https://example.supabase.co", service: "service-key" },
    fetchImpl: async (input, init) => {
      url = String(input);
      const headers = new Headers(init?.headers);
      auth = headers.get("authorization") || "";
      body = String(init?.body ?? "");
      return new Response("{}", { status: 200 });
    },
    sql: async () => {
      throw new Error("sql should not run");
    },
  });
  assert.equal(via, "admin");
  assert.equal(url, "https://example.supabase.co/auth/v1/admin/users/user-1");
  assert.equal(auth, "Bearer service-key");
  const parsed = JSON.parse(body) as ReturnType<typeof consentAdminBody> & { password?: string };
  assert.deepEqual(parsed.app_metadata.consent, record);
  assert.equal(parsed.user_metadata.terms_accepted_at, record.accepted_at);
  assert.equal(parsed.user_metadata.terms_version, TERMS_VERSION);
  assert.equal(parsed.user_metadata.privacy_version, PRIVACY_VERSION);
  assert.equal("source" in parsed.user_metadata, false);
  assert.equal("password" in parsed, false);
  assert.match(CONSENT_WRITE_SQL, /jsonb_set\(coalesce\(raw_app_meta_data/);
  assert.match(CONSENT_WRITE_SQL, /raw_user_meta_data/);

  let sqlRecord: StoredConsent | null = null;
  const logged: string[] = [];
  const write = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    const failed = await deliverConsent("user-1", record, {
      admin: { url: "https://example.supabase.co", service: "service-key" },
      fetchImpl: async () => new Response("no", { status: 500 }),
      sql: async (_id, row) => {
        sqlRecord = row;
      },
    });
    assert.equal(failed, "sql");
    assert.deepEqual(sqlRecord, record);

    let threw = false;
    const offline = await deliverConsent("user-1", record, {
      admin: { url: "https://example.supabase.co", service: "service-key" },
      fetchImpl: async () => {
        threw = true;
        throw new Error("offline");
      },
      sql: async () => undefined,
    });
    assert.equal(threw, true);
    assert.equal(offline, "sql");
  } finally {
    console.error = write;
  }
  assert.equal(logged.length, 2);
  for (const line of logged) {
    assert.match(line, /consent admin update failed; using SQL merge/);
    assert.equal(line.includes("service-key"), false);
    assert.equal(line.includes("user-1"), false);
  }

  const local = await deliverConsent("user-1", record, {
    admin: null,
    fetchImpl: async () => {
      throw new Error("no admin");
    },
    sql: async () => undefined,
  });
  assert.equal(local, "sql");
});

test("creating a company rejects a missing checkbox when app_metadata consent is absent", async () => {
  const bucket = memoryRepo(null);
  const result = await createFirm({
    userId: "user-1",
    email: "owner@example.com",
    kind: "firm",
    name: "北門",
    contactName: "林",
    phone: "0912000000",
    partnerCode: "",
    consent: false,
    consentRepo: bucket.repo,
  });
  assert.deepEqual(result, { ok: false, error: "consent" });
  assert.equal(bucket.writes.length, 0);
});

test("login re-consent rejects a missing or older checkbox tick and records a fresh one", async () => {
  const missing = memoryRepo(null);
  const blocked = await passConsentGate("user-1", "reconsent", false, missing.repo);
  assert.deepEqual(blocked, { ok: false, error: "consent" });
  assert.equal(consentGateTarget(null, "reconsent", "/auth/continue"), "/consent?next=%2Fauth%2Fcontinue");
  const stale = buildStoredConsent("signup", new Date("2026-01-01T00:00:00.000Z"));
  stale.terms_version = "2026-01-01";
  const older = memoryRepo(stale);
  const stillBlocked = await entryConsentRedirect("user-1", "reconsent", "/m", older.repo);
  assert.equal(stillBlocked, "/consent?next=%2Fm");
  const saved = await passConsentGate("user-1", "reconsent", true, older.repo);
  assert.equal(saved.ok, true);
  assert.equal(older.writes.length, 1);
  assert.equal(older.writes[0].source, "reconsent");
  assert.equal(older.writes[0].terms_version, TERMS_VERSION);
  assert.equal(older.writes[0].privacy_version, PRIVACY_VERSION);
  assert.match(older.writes[0].accepted_at, /^\d{4}-\d{2}-\d{2}T/);
  const again = await passConsentGate("user-1", "reconsent", false, older.repo);
  assert.deepEqual(again, { ok: true, recorded: false });
  assert.equal(older.writes.length, 1);
});

test("portal entry rejects a missing checkbox and records source portal", async () => {
  const bucket = memoryRepo(null);
  assert.equal(await entryConsentRedirect("user-1", "portal", "/o", bucket.repo), "/consent/portal?next=%2Fo");
  assert.equal(await entryConsentRedirect("user-1", "portal", "/t", bucket.repo), "/consent/portal?next=%2Ft");
  const blocked = await passConsentGate("user-1", "portal", false, bucket.repo);
  assert.deepEqual(blocked, { ok: false, error: "consent" });
  assert.equal(bucket.writes.length, 0);
  const saved = await passConsentGate("user-1", "portal", true, bucket.repo);
  assert.equal(saved.ok, true);
  assert.equal(bucket.writes[0].source, "portal");
  assert.equal(consentGateTarget(bucket.writes[0], "portal", "/o"), null);
});

test("team invite rejects a missing checkbox before a user is written", () => {
  assert.equal(teamInviteBlocked("team_member", false), true);
  assert.equal(teamInviteBlocked("team_member", undefined), true);
  assert.equal(teamInviteBlocked("team_member", true), false);
  assert.equal(teamInviteBlocked("owner", false), false);
  assert.equal(teamInviteBlocked("tenant", false), false);
  const auth = readFileSync(new URL("./auth.ts", import.meta.url), "utf8");
  const once = auth.slice(auth.indexOf("async function acceptInviteOnce"), auth.indexOf("export async function listSessions"));
  const blockedAt = once.indexOf("teamInviteBlocked");
  const userAt = once.indexOf("upsertInvitedUser");
  const writeAt = once.indexOf('writeConsent(userId, "invite")');
  // Spec-Change: B-041 S-a2.4 (DESIGN-r3 §5): the invite session also carries its staff-context hint argument.
  const sessionAt = once.indexOf("createSession(userId, true, meta, { hint:");
  assert.ok(blockedAt > 0 && userAt > blockedAt, "consent is rejected before the login is written");
  assert.ok(writeAt > userAt && sessionAt > writeAt, "invite consent is stored before the session");
  const actions = readFileSync(new URL("./auth-actions.ts", import.meta.url), "utf8");
  assert.match(actions, /formData\.get\("consent"\) === "on"/);
});

test("each gate calls the server helper before the protected action", () => {
  const signup = readFileSync(new URL("./signup.ts", import.meta.url), "utf8");
  const firm = signup.slice(signup.indexOf("export async function createFirm"), signup.length);
  assert.ok(firm.indexOf("passConsentGate") < firm.indexOf("INSERT INTO organizations"));
  assert.match(firm, /"reconsent"/);
  const actions = readFileSync(new URL("./consent-actions.ts", import.meta.url), "utf8");
  assert.match(actions, /passConsentGate\(identity\.user_id, "reconsent"/);
  assert.match(actions, /passConsentGate\(session\.userId, "portal"/);
  assert.match(actions, /if \(!gate\.ok\) redirect/);
  const enter = readFileSync(new URL("../app/api/auth/enter/route.ts", import.meta.url), "utf8");
  const enterPage = readFileSync(new URL("../app/auth/enter/page.tsx", import.meta.url), "utf8");
  assert.match(enter, /resolveEntryLocation/);
  assert.match(enterPage, /resolveEntryLocation/);
  assert.match(readFileSync(new URL("./sign-out.ts", import.meta.url), "utf8"), /\/auth\/enter\?next=/);
  const manager = readFileSync(new URL("../app/m/layout.tsx", import.meta.url), "utf8");
  const owner = readFileSync(new URL("../app/o/layout.tsx", import.meta.url), "utf8");
  const tenant = readFileSync(new URL("../app/t/layout.tsx", import.meta.url), "utf8");
  assert.match(manager, /requireCurrentConsent\(session, "page"/);
  assert.match(owner, /requireCurrentConsent\(session, "page"/);
  assert.match(tenant, /requireCurrentConsent\(session, "page"/);
  const signupStart = signup.slice(signup.indexOf("export async function startSignup"), signup.indexOf("export async function resendSignup"));
  assert.match(signupStart, /writeConsent\([^)]*"signup"/);
});

test("a client-supplied user id cannot choose who receives the consent write", () => {
  const actions = readFileSync(new URL("./consent-actions.ts", import.meta.url), "utf8");
  const firmAction = readFileSync(new URL("./signup-actions.ts", import.meta.url), "utf8");
  const acceptAction = readFileSync(new URL("./auth-actions.ts", import.meta.url), "utf8");
  const auth = readFileSync(new URL("./auth.ts", import.meta.url), "utf8");
  const signup = readFileSync(new URL("./signup.ts", import.meta.url), "utf8");
  const firmPage = readFileSync(new URL("../app/signup/firm/page.tsx", import.meta.url), "utf8");
  const consentPage = readFileSync(new URL("../app/consent/page.tsx", import.meta.url), "utf8");
  const portalPage = readFileSync(new URL("../app/consent/portal/page.tsx", import.meta.url), "utf8");
  for (const source of [actions, firmAction, acceptAction, auth, signup, firmPage, consentPage, portalPage]) {
    assert.equal(source.includes('formData.get("userId")'), false);
    assert.equal(source.includes('formData.get("user_id")'), false);
    assert.equal(source.includes("searchParams.get(\"userId\")"), false);
    assert.equal(source.includes("searchParams.get(\"user_id\")"), false);
    assert.equal(source.includes("params.userId"), false);
    assert.equal(source.includes("params.user_id"), false);
  }
  assert.match(actions, /passConsentGate\(identity\.user_id, "reconsent"/);
  assert.match(actions, /passConsentGate\(session\.userId, "portal"/);
  assert.match(actions, /readSignupIdentity\(\)/);
  assert.match(actions, /readSession\(\)/);
  const create = firmAction.slice(firmAction.indexOf("export async function actionCreateFirm"), firmAction.indexOf("export async function actionRequestUpgrade"));
  assert.match(create, /userId: identity\.user_id/);
  assert.match(create, /readSignupIdentity\(\)/);
  const accept = acceptAction.slice(acceptAction.indexOf("export async function actionAccept"), acceptAction.indexOf("export async function actionIssuePortalInvite"));
  assert.equal(accept.includes("userId"), false);
  assert.match(accept, /formData\.get\("consent"\) === "on"/);
  const once = auth.slice(auth.indexOf("async function acceptInviteOnce"), auth.indexOf("export async function listSessions"));
  const lookedUp = once.indexOf("upsertInvitedUser(client, row.email");
  const written = once.indexOf('writeConsent(userId, "invite")');
  assert.ok(lookedUp > 0 && written > lookedUp);
  const started = signup.slice(signup.indexOf("export async function startSignup"), signup.indexOf("export async function resendSignup"));
  assert.equal(started.includes("formData"), false);
  // Who startSignup may write is a database behaviour test: an unconfirmed account
  // with the wrong password keeps both metadata columns. See consent-followups.
  const verified = started.indexOf("existing.email_confirmed_at && matches && !existing.has_firm");
  const verifiedWrite = started.indexOf('writeConsent(existing.id, "signup"', verified);
  const created = started.indexOf("INSERT INTO auth.users");
  const createdWrite = started.indexOf('writeConsent(userId, "signup"', created);
  assert.ok(verified > 0 && verifiedWrite > verified, "a confirmed account is written only after the password matches");
  assert.ok(created > 0 && createdWrite > created, "a user this request just inserted can be written");
});

test("PLT-59 shared portal append writer records the server-current versions without modifying prior rows", async () => {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const record = buildStoredConsent("portal");
  await appendConsentOn({ query: async (sql, params) => { calls.push({sql, params}); } }, "user-1", record);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /INSERT INTO public.consents/);
  assert.match(calls[0].sql, /ON CONFLICT .* DO NOTHING/);
  assert.doesNotMatch(calls[0].sql, /UPDATE|DELETE/);
  assert.deepEqual(calls[0].params, ["user-1", record.accepted_at, TERMS_VERSION, PRIVACY_VERSION, "portal"]);
  assert.equal(consentGateTarget(record, "portal", "/t"), null);
});


test("PLT-55-AC13: vendor notifications preserve identity and reconsent redirects", async () => {
  const next = "/vendor-account/notifications?cursor=synthetic";
  const destination = "/vendor-account/notifications";
  for (const location of ["/vendor-account", "/login?next=%2Fvendor-account", "/consent?next=%2Fvendor-account"]) {
    const actual = await resolveEntryLocationForNotifications(next, null, async (path, session) => {
      assert.equal(path, "/vendor-account");
      assert.equal(session, null);
      return location;
    });
    // Spec-Change: CoS 2026-12-19, PLT-55-AC13 fixes the destination to the constant path.
    assert.equal(actual, location === "/vendor-account" ? destination : location.replace("%2Fvendor-account", encodeURIComponent(destination)));
  }
  for (const path of ["/vendor-account", "/t/pay", "/vendor-account/notifications-other", "https://example.invalid"]) {
    assert.equal(await resolveEntryLocationForNotifications(path, null, async (requested, session) => {
      assert.equal(requested, path);
      assert.equal(session, null);
      return "/auth/continue";
    }), "/auth/continue");
  }
  const session = { userId: "synthetic", kind: "tenant" };
  assert.equal(await resolveEntryLocationForNotifications(next, session, async (requested, active) => {
    assert.equal(requested, next);
    assert.equal(active, session);
    return "/consent/portal";
  }), "/consent/portal");
});

test("PLT-55-AC13 entry next is the constant notifications path", async () => {
  const destination = "/vendor-account/notifications";
  const origin = "https://internal.invalid";
  const matchingPaths = [
    destination,
    "/vendor-account/notifications?next=https://evil.example",
    "/vendor-account/notifications?x=%2F%2Fevil.example",
    "/vendor-account/notifications#//evil",
    "/vendor-account/notifications?next=%252F%252Fevil.example",
    "https://app.condola.app/vendor-account/notifications?next=https://evil.example",
  ];
  for (const input of matchingPaths) {
    for (const location of [
      "/vendor-account",
      "/login?next=%2Fvendor-account",
      "/consent?next=%2Fvendor-account",
      "/login?note=next=%2Fvendor-account&next=%2Fvendor-account&next=%2Fstaff",
    ]) {
      const actual = await resolveEntryLocationForNotifications(input, null, async (path, session) => {
        assert.equal(path, "/vendor-account", input);
        assert.equal(session, null);
        return location;
      });
      const url = new URL(actual, origin);
      assert.equal(url.origin, origin, input);
      assert.ok(!actual.includes("//"), input);
      assert.equal(url.hash, "", input);
      if (location === "/vendor-account") {
        assert.equal(actual, destination, input);
      } else {
        const delegated = new URL(location, origin);
        assert.equal(url.pathname, delegated.pathname, input);
        assert.deepEqual(url.searchParams.getAll("next"), [destination], input);
        assert.equal(url.searchParams.get("note"), delegated.searchParams.get("note"), input);
      }
    }
  }

  for (const input of [
    "/vendor-account/notifications%2F..%2F..%2Fstaff",
    "//evil.example/vendor-account/notifications",
    "/vendor-account/notifications/",
    null,
  ]) {
    const location = "/login?next=%2Fvendor-account";
    const actual = await resolveEntryLocationForNotifications(input, null, async (path, session) => {
      assert.equal(path, input);
      assert.equal(session, null);
      return location;
    });
    assert.equal(actual, location);
    assert.equal(new URL(actual, origin).origin, origin);
    assert.ok(!actual.includes("//"));
  }
});

test("PLT-55-AC13: only known admission redirects with the vendor account next are rewritten", async () => {
  for (const location of [
    "/other?next=%2Fvendor-account",
    "/consent/portal?next=%2Fvendor-account",
    "/login?next=%2Fvendor-account%2Fother",
    "/consent?next=%252Fvendor-account",
    "/login?note=next=%2Fvendor-account",
    "/login",
    "http://[",
  ]) {
    assert.equal(await resolveEntryLocationForNotifications("/vendor-account/notifications", null, async (path, session) => {
      assert.equal(path, "/vendor-account");
      assert.equal(session, null);
      return location;
    }), location);
  }
});
