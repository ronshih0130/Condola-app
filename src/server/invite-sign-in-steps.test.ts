import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as joinCode from "./join-code";
import * as names from "../lib/cookie-names";
import * as auth from "./auth";
import * as card from "./invite-accept-v3";
import { phoneAlias } from "./line/phone-return";
import * as person from "./person-lock";
import * as origin from "./public-origin";
import * as terms from "./shown-terms";
import * as shown from "../lib/shown-terms";
import * as entry from "./sign-out";
import * as signupBrowser from "./signup-browser";
import * as totp from "./totp";

// As in PLT-56, exercise the real actions with an in-memory request and cookie jar.
function load<T>(file: string, mocks: Record<string, unknown>): T {
  const { outputText } = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("require", "exports", outputText)((name: string) => mocks[name] ?? {}, exports);
  return exports as T;
}

test("PLT-34 an enabled factor takes precedence over company enrolment", async () => {
  const user = crypto.randomUUID(), invitationId = crypto.randomUUID();
  let enabled = true, required = true;
  const challenges = new Map<string, { purpose: string; totp_secret: string | null }>();
  const query = async (sql: string, args: string[]) => {
    if (sql.includes("FROM user_mfa")) return { rows: [{ enabled, totp_secret: enabled ? totp.randomBase32() : null }] };
    if (sql.includes("FROM org_members")) return { rows: [{ required }] };
    if (sql.includes("SELECT email FROM auth.users")) return { rows: [] };
    if (/^(BEGIN|COMMIT|SET LOCAL lock_timeout = '3s')$/.test(sql) || sql.endsWith("FOR NO KEY UPDATE")) return { rows: [] };
    if (sql.includes("INSERT INTO auth_challenges")) {
      assert.match(sql, /interval '10 minutes'/);
      assert.match(sql, /'email'/);
      challenges.set(args[0], { purpose: args[2], totp_secret: args[4] });
      return { rows: [] };
    }
    if (sql.includes("FROM auth_challenges")) return { rows: [challenges.get(args[0])] };
    assert.fail("unexpected sign-in operation");
  };
  const core = load<typeof auth>("./auth.ts", { "node:crypto": crypto, "./totp": totp, "./person-lock": person,
    "./db": { query, withClient: (run: (client: unknown) => unknown) => run({ query }) } });
  const decide = () => core.signInChallenge(user, "", true, { invitationId });
  const first = await decide();
  assert.ok(first?.step === "2fa");
  assert.equal((await core.peekChallenge(first.challengeId))?.purpose, "2fa");
  assert.equal(await core.peekChallenge(first.challengeId.replace(invitationId, crypto.randomUUID())), null);
  enabled = false;
  const second = await decide();
  assert.ok(second?.step === "enroll");
  assert.ok((await core.peekChallenge(second.challengeId))?.secret);
  required = false;
  assert.equal(await decide(), null);
  assert.equal(challenges.size, 2);
});

function request(kind: "tenant" | "owner" | "team_member" = "tenant", step = "2fa", brandV3 = true) {
  const challengeId = crypto.randomUUID();
  const pending = { ok: false, step, challengeId };
  const current = names.cookieName(names.SESSION_COOKIE);
  const challenge = names.cookieName(names.CHALLENGE_COOKIE);
  const jar = new Map<string, string>();
  const writes: string[] = [];
  const mocks = {
    "next/headers": { headers: async () => new Headers(), cookies: async () => ({
      get: (key: string) => jar.has(key) ? { value: jar.get(key) } : undefined,
      delete: (key: string) => jar.delete(key),
      set: (key: string, value: string, options: { maxAge?: number; httpOnly?: boolean }) => {
        if (!options.maxAge && !value) return jar.delete(key);
        if (key === challenge) assert.ok(options.httpOnly && options.maxAge === 600);
        writes.push(key);
        jar.set(key, value);
      },
    }) },
    "next/navigation": { redirect: (path: string) => { throw Object.assign(new Error(path), { digest: "NEXT_REDIRECT" }); } },
    "@/lib/cookie-names": names, "./sign-out": entry, "./public-origin": origin, "./backup": names,
    "./org-scope": { clearStoredEnvChoice: () => {} }, "./portal-role": names, "./joined-company": { staysAtStaffCompany: async () => false },
    "./session": { readSession: async () => null, requestPrefs: async () => ({ locale: "zh-TW" }) },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => null },
    "./invite-accept-v3": card, "./line/phone-return": { phoneAlias }, "./shown-terms": terms, "../lib/shown-terms": shown, "./join-code": joinCode,
    "./join-by-code": { joinByCode: async () => ({ accepted: { ...pending, kind, destination: kind === "tenant" ? "/t" : "/o/statements" } }) },
    "./auth": {
      ...auth,
      describeInvite: async () => ({ kind, state: "ready" }),
      teamInviteName: async () => "",
      describeInviteForPage: async () => ({ view: { kind, state: "ready" }, page: { brandV3 } }),
      acceptInvite: async () => ({ ...pending, kind, destination: kind === "tenant" ? "/t" : "/o/statements" }),
      signIn: async () => ({ ...pending, destination: "firm" }),
      completeSecondFactor: async () => ({ ok: true, token: crypto.randomUUID(), remember: true,
        inviteDestination: kind === "team_member" ? "/auth/continue" : kind === "tenant" ? "/t" : "/o/statements",
        ...(step === "enroll" ? { backupCodes: [crypto.randomUUID()] } : {}) }),
    },
    "./signup-browser": signupBrowser,
    "./signup": { startSignup: async () => pending, confirmSignupToken: async () => pending,
      confirmSupabaseAccessToken: async () => pending, confirmSupabaseTokenHash: async () => pending },
    "./signup-gotrue": { signupVerifyType: () => "email" },
    "./signup-admission": { brandV3SignupEnabled: async () => false },
  };
  const actions = load<typeof import("./auth-actions")>("./auth-actions.ts", mocks);
  const expectStep = async (run: Promise<unknown>, next = "") => {
    await assert.rejects(run, { message: `/login?step=${step}${next ? "&next=" + encodeURIComponent(next) : ""}` });
    assert.deepEqual(writes, [challenge]);
    assert.ok(jar.get(challenge) === challengeId && !jar.has(current));
    writes.length = 0;
  };
  return { actions, mocks, jar, current, expectStep };
}

test("PLT-56 owner and tenant actions set only a challenge before continuing", async () => {
  const form = new FormData();
  const legacy = request("tenant", "2fa", false);
  legacy.jar.set(legacy.current, crypto.randomUUID());
  await legacy.expectStep(legacy.actions.actionAccept(form), "/t");
  for (const mode of ["create", "signin"]) {
    form.set("mode", mode);
    form.set("consent", "on");
    form.set("step", "join");
    form.set(shown.SHOWN_TERMS_FIELD, await terms.shownTerms());
    const v3 = request("owner");
    await v3.expectStep(v3.actions.actionAcceptInviteV3(form), "/consent/portal?next=%2Fo%2Fstatements&v=3");
  }
});

test("OWN-37-AC4 an Email join opens the invitation's company, also after the second step; a refusal changes no choice", async () => {
  const company = names.cookieName(names.ORG_COOKIE), lease = names.cookieName(names.LEASE_COOKIE);
  const joined = crypto.randomUUID(), other = crypto.randomUUID();
  for (const kind of ["tenant", "owner"] as const) for (const entry of ["actionAccept", "actionAcceptInviteV3", "actionSecondFactor"] as const) for (const accepted of [true, false]) {
    const { actions, mocks, jar } = request(kind, "2fa", entry !== "actionAccept");
    const destination = kind === "tenant" ? "/t" : "/o/statements";
    Object.assign(mocks["./auth"], {
      acceptInvite: async () => accepted ? { ok: true, token: "t", role: null, kind, destination, orgId: joined } : { ok: false, error: "auth", kind },
      completeSecondFactor: async () => accepted ? { ok: true, token: "t", remember: true, inviteDestination: destination, inviteOrgId: joined } : { ok: false, error: "invalid" },
    });
    jar.set(company, other); jar.set(lease, "their-other-lease");
    const form = new FormData();
    // A company in the request is never read.
    for (const [key, value] of Object.entries({ mode: "signin", orgId: other, org: other, inviteOrgId: other })) form.set(key, value);
    await assert.rejects(actions[entry](form), { digest: "NEXT_REDIRECT" });
    assert.deepEqual([jar.get(company), jar.get(lease)], accepted ? [joined, undefined] : [other, "their-other-lease"], `${kind} ${entry} ${accepted}`);
  }
  // An ordinary second step is not a join: the last chosen company stays.
  const { actions, mocks, jar } = request();
  Object.assign(mocks["./auth"], { completeSecondFactor: async () => ({ ok: true, token: "t", remember: true }) });
  jar.set(company, other);
  await assert.rejects(actions.actionSecondFactor(new FormData()), { digest: "NEXT_REDIRECT" });
  assert.equal(jar.get(company), other);
});

test("PLT-34 staff join opens enrolment before staff entry", async () => {
  const { actions, expectStep } = request("team_member", "enroll");
  await expectStep(actions.actionAcceptTeamJoin({ step: "join", code: "123456", token: crypto.randomBytes(32).toString("base64url"),
    name: "", password: "", confirm: "", consent: true, shown: await terms.shownTerms() }));
});

test("PLT-56 a colleague whose link is busy is asked to try again; a used link says so", async t => {
  const saved = process.env.ESIGN_EMAIL_SECRET;
  t.after(() => { if (saved === undefined) delete process.env.ESIGN_EMAIL_SECRET; else process.env.ESIGN_EMAIL_SECRET = saved; });
  process.env.ESIGN_EMAIL_SECRET = crypto.randomBytes(32).toString("hex");
  const { actions, mocks, jar } = request("team_member");
  const token = crypto.randomBytes(32).toString("base64url"), shownNow = await terms.shownTerms();
  const held = { id: crypto.randomUUID(), email: "colleague@example.test", shown: shownNow, agreedAt: Date.now(), token, name: "Synthetic" };
  const slot = joinCode.joinCodeCookie(joinCode.STAFF_SLOT);
  jar.set(slot, joinCode.sealJoinCode(joinCode.STAFF_SLOT, held));
  for (const [answer, error] of [["timeout", "errors.portalTimeout"], ["used", "errors.teamInviteUnavailable"], ["auth", "i_portal_password_wrong"]] as const) {
    Object.assign(mocks["./auth"], { acceptInvite: async () => ({ ok: false, error: answer, kind: "team_member" }) });
    assert.deepEqual(await actions.actionAcceptTeamJoin({ step: "signin", token, name: "", password: "Synthetic-1234", confirm: "", consent: true, shown: shownNow }),
      { ok: false, error });
    assert.ok(jar.has(slot), "the code stays for the next try");
  }
});

test("MGT-159 signup and confirmation actions return to firm setup after the second step", async () => {
  const { mocks, actions, expectStep } = request();
  const legacy = load<typeof import("./signup-actions")>("./signup-actions.ts", mocks);
  const form = new FormData();
  for (const action of [actions.actionSignIn, legacy.actionStartSignup, legacy.actionConfirmToken, legacy.actionConfirmSupabaseHash]) {
    await expectStep(action(form), "/signup/firm");
  }
  await expectStep(legacy.actionConfirmSupabase(""), "/signup/firm");
  mocks["./signup-admission"].brandV3SignupEnabled = async () => true;
  const v3 = load<typeof import("./signup-v3")>("./signup-v3.ts", mocks);
  await expectStep(v3.startSignupV3("", form), "/signup/firm");
});

test("PLT-56 the second step preserves the portal consent card through enrolment", async () => {
  const next = "/consent/portal?next=%2Ft&v=3";
  const form = new FormData();
  form.set("next", next);
  await assert.rejects(request().actions.actionSecondFactor(form), { message: next });
  await assert.rejects(request("tenant", "enroll").actions.actionSecondFactor(form),
    { message: "/login?step=backup&next=" + encodeURIComponent(next) });
});

test("PLT-34 completion follows the accepted invitation even with an earlier return path", async () => {
  const form = new FormData();
  form.set("next", "/signup/firm");
  for (const [kind, message] of [["tenant", "/t"], ["owner", "/o/statements"], ["team_member", entry.sessionEntryPath("/auth/continue")]] as const) {
    await assert.rejects(request(kind).actions.actionSecondFactor(form), { message });
  }
});
