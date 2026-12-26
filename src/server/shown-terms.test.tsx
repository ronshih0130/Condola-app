// Nobody accepts a text other than the one they were shown: the check, every place that uses it, and a page from before a
// release. No database, no network.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { ConsentGateForm } from "../components/consent-check";
import { PartnerConsentScreen } from "../components/partner-consent-form";
import { partnerConsentStrings } from "../i18n/lanes/partner-consent";
import * as lib from "../lib/shown-terms";
import en from "../i18n/en.json";
import zh from "../i18n/zh-TW.json";
import { staleForms } from "../../stale-form.mjs";
import { acceptInviteV3Core } from "./invite-accept-v3";
import { refuseOtherPartnerText, verifiedPartnerDocuments } from "./partner-consent";
import { partnerTestRuntime, shownBy } from "./partner-consent-test-fixture";
import * as joinCode from "./join-code";
import * as terms from "./shown-terms";

(globalThis as typeof globalThis & { React?: typeof React }).React = React;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const now = { terms: sha(readFileSync("content/legal/terms.md", "utf8")), privacy: sha(readFileSync("content/legal/privacy.md", "utf8")) };
const other = sha("another text"), current = lib.shownTermsValue(now);

test("the checksums are those of the exact texts that /terms and /privacy serve", async () => {
  assert.equal(await terms.shownTerms(), `${now.terms}.${now.privacy}`);
  for (const name of ["terms", "privacy"]) {
    assert.match(readFileSync(`src/app/${name}/page.tsx`, "utf8"), new RegExp(`import ${name} from "../../../content/legal/${name}\\.md";[^]*markdown=\\{${name}\\}`));
  }
});

test("the same texts pass, another text is named, and a missing or malformed value is unknown", () => {
  assert.equal(lib.termsChange(current, now), null);
  assert.equal(lib.termsChange(`${other}.${now.privacy}`, now), "terms");
  assert.equal(lib.termsChange(`${now.terms}.${other}`, now), "privacy");
  assert.equal(lib.termsChange(`${other}.${other}`, now), "both");
  for (const value of [undefined, null, "", "x", now.terms, `${current}.${other}`, ` ${current}`, current.toUpperCase(), `${now.terms}.`, 1, [current]]) {
    assert.equal(lib.termsChange(value, now), "unknown", String(value));
  }
});

// ---- the real actions, around stubs that record what they would write ----
const compiled = (file: string) => ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
type Action = (...args: unknown[]) => Promise<unknown>;
function actions() {
  const written: string[] = [], write = (name: string, answer: unknown) => async () => { written.push(name); return answer; };
  const mocks: Record<string, unknown> = {
    "next/headers": { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }) },
    "next/navigation": { redirect: (to: string) => { throw Object.assign(Error(to), { digest: "NEXT_REDIRECT" }); }, notFound: () => { throw Error("404"); } },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (session: unknown) => session },
    "./shown-terms": terms, "../lib/shown-terms": lib,
    "./consent-gate": { consentNextPath: (next: string) => next, requireCurrentConsent: async () => {},
      passConsentGate: async (_: string, source: string, ticked: boolean) => ticked ? (written.push(source), { ok: true }) : { ok: false } },
    "./session": { readSession: async () => who, requestPrefs: async () => ({ locale: "zh-TW" }) },
    "./signup": { readSignupIdentity: async () => ({ user_id: "u", email: "a@example.test", confirmed: true, partner_code: "" }),
      startSignup: write("sign-up", { ok: true, status: "verify", email: "a@example.test", devToken: null }),
      createFirm: async (input: { partnerShown: unknown; partnerConsent: boolean }) => {
        const refused = refuseOtherPartnerText(input.partnerShown, documents);
        if (refused) return { ok: false, error: "consent", refused };
        written.push("company"); throw Error("created");
      } },
    "./signup-admission": { brandV3SignupEnabled: async () => v3, signupCohort: async () => null }, "./partner-consent": { partnerRequestMeta: () => ({ ip: null, ua: null }) },
    "./unit-qr-ingress": { unitQrClientIp: () => null, unitQrIngress: () => ({}) }, "./public-origin": { requestOrigin: () => "https://app.test" },
    "./line/phone-return": { phoneAlias: /^line-[a-f0-9]{24}$/ }, "./invite-accept-v3": { acceptInviteV3Core },
    "./join-code": joinCode, "./join-by-code": { joinByCode: write("join", { answer: { step: "form", error: "email" } }) },
    "./auth": { describeInviteForPage: write("invitation read", { view: { kind: "tenant", state: "ready" }, page: { brandV3: true } }),
      teamInviteName: async () => "", describeInvite: async () => ({ kind: "team_member", state: "ready", email: "a@example.test" }),
      acceptInvite: write("join", { ok: false, error: "auth", kind: "tenant" }) },
  };
  let who: unknown = null, v3 = false, documents: NonNullable<Awaited<ReturnType<typeof verifiedPartnerDocuments>>> = [];
  const load = (file: string) => {
    const exports: Record<string, Action> = {};
    new Function("require", "exports", compiled(file))((name: string) => mocks[name] ?? {}, exports);
    return exports;
  };
  return { written, load, as: (kind: string) => { who = kind ? { kind, userId: "u", email: "a@example.test" } : null; },
    brand: (on: boolean) => { v3 = on; }, serve: (docs: typeof documents) => { documents = docs; } };
}
const form = (values: Record<string, string>) => { const data = new FormData(); for (const [k, v] of Object.entries(values)) data.set(k, v); return data; };
const landed = async (run: Promise<unknown>) => { try { return await run; } catch (error) { return (error as Error).message; } };
const PLACES = [
  { name: "sign-up", file: "./signup-actions.ts", action: "actionStartSignup", again: "/signup?error=terms" },
  { name: "sign-up 3.0", file: "./signup-v3.ts", action: "startSignupV3", v3: true, again: "/signup?error=terms" },
  { name: "asked again, staff and vendors", file: "./consent-actions.ts", action: "actionAcceptReconsent", fields: { next: "/m" }, again: "/consent?next=%2Fm&error=terms" },
  { name: "asked again, tenants and owners", file: "./consent-actions.ts", action: "actionAcceptPortalConsent", as: "tenant", fields: { next: "/t", v: "3" }, again: "/consent/portal?next=%2Ft&error=terms&v=3" },
  { name: "a tenant or owner joins by Email", file: "./auth-actions.ts", action: "actionAcceptInviteV3",
    fields: { token: "abc", mode: "create", step: "send", password: "Fresh1234", confirm: "Fresh1234" }, again: "/accept/abc?mode=create&error=terms" },
] as const;

for (const place of PLACES) {
  test(`${place.name}: nothing is read or written for another text; the current text passes`, async () => {
    const at = actions(); at.as("as" in place ? place.as : ""); at.brand("v3" in place);
    const action = at.load(place.file)[place.action];
    const send = (shown?: string) => {
      const data = form({ consent: "on", ...("fields" in place ? place.fields : {}), ...(shown === undefined ? {} : { [lib.SHOWN_TERMS_FIELD]: shown }) });
      return landed(place.action === "startSignupV3" ? action("", data) : action(data));
    };
    for (const [shown, change] of [[`${now.terms}.${other}`, "privacy"], [`${other}.${now.privacy}`, "terms"], [`${other}.${other}`, "both"]]) {
      assert.deepEqual(await send(shown), { change, shown: current });
    }
    // A form that doesn't name its text comes back with the current one.
    for (const shown of [undefined, "", "tampered"]) assert.equal(await send(shown), place.again);
    assert.deepEqual(at.written, []);
    // The next click sends what the refusal gave back.
    assert.notDeepEqual(await send(current), { change: "both", shown: current });
    assert.ok(at.written.length > 0);
  });
}

test("a member joins the team: another text is refused before the invitation is accepted", async () => {
  const at = actions(), join = at.load("./auth-actions.ts").actionAcceptTeamJoin;
  const input = { token: "a".repeat(43), step: "send", name: "Mei", password: "Fresh1234", confirm: "Fresh1234", consent: true };
  assert.deepEqual(await join({ ...input, shown: `${now.terms}.${other}` }), { change: "privacy", shown: current });
  assert.deepEqual(await join(input), { ok: false, error: "errors.consentRequired" });
  assert.deepEqual(at.written, []);
  await join({ ...input, shown: current });
  assert.deepEqual(at.written, ["join"]);
});

test("a new company: the refusal carries the current text with its version and date", async () => {
  const runtime = partnerTestRuntime(), documents = (await verifiedPartnerDocuments("zh-TW", runtime))!;
  for (const [file, action] of [["./signup-actions.ts", "actionCreateFirm"], ["./signup-v3.ts", "createFirmV3"]] as const) {
    const at = actions(); at.brand(action === "createFirmV3"); at.serve(documents);
    const send = (shown?: string) => {
      const data = form({ kind: "firm", partnerConsent: "on", partnerAuthority: "on", ...(shown === undefined ? {} : { [lib.SHOWN_PRIVACY_FIELD]: shown }) });
      const run = at.load(file)[action]; return landed(action === "createFirmV3" ? run("", data) : run(data));
    };
    assert.deepEqual(await send(other), { change: "privacy", shown: documents[0].sha256, documents });
    assert.equal(await send(), "/signup/firm?error=terms");
    assert.deepEqual(at.written, []);
    await send(shownBy(runtime));
    assert.deepEqual(at.written, ["company"]);
  }
});

test("both languages show the same text today; a text of another language has its own checksum and is refused", async () => {
  const runtime = partnerTestRuntime();
  const [chinese] = (await verifiedPartnerDocuments("zh-TW", runtime))!, [english] = (await verifiedPartnerDocuments("en", runtime))!;
  assert.equal(english.sha256, chinese.sha256);
  assert.equal(refuseOtherPartnerText(chinese.sha256, [english]), null, "switching the language refuses nobody");
  const translated = { ...english, sha256: other, locale: "en" as const, fallback: false };
  assert.deepEqual(refuseOtherPartnerText(chinese.sha256, [translated]), { change: "privacy", shown: other, documents: [translated] });
});

// ---- no place can forget it ----
const sources = (readdirSync("src", { recursive: true }) as string[]).filter(f => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
  .map(f => join("src", f)).map(file => ({ file, text: readFileSync(file, "utf8") }));

test("guard: every form that accepts one of the two texts sends what it showed", () => {
  const boxes = sources.filter(({ text }) => /<input[^>]*type="checkbox"[^>]*name="(?:consent|partnerConsent)"/.test(text)).map(({ file }) => file).sort();
  // The lease page's box is the consent to sign. In the LINE join this name is the box for the LINE account; its box for these
  // texts has another name and its own guard (line-shown-terms-browser.test.ts).
  assert.deepEqual(boxes.filter(file => !file.startsWith("src/server/line/")),
    ["src/app/m/leases/[id]/page.tsx", "src/components/consent-check.tsx", "src/components/partner-consent-form.tsx"], "the tick exists in the two shared fields only");
  const uses = sources.filter(({ text }) => /<(?:LegalConsentCheckbox|PartnerConsentFields)\b/.test(text));
  assert.deepEqual(uses.map(({ file }) => file).sort(), [
    "src/components/consent-check.tsx", "src/components/firm-steps.tsx", "src/components/partner-consent-form.tsx", "src/components/signup-form.tsx",
    "src/components/signup-password.tsx", "src/components/team-join.tsx", "src/components/v3/invite/invite-accept.tsx", "src/components/v3/invite/join-by-email.tsx", "src/components/v3/signup/account.tsx", "src/components/v3/signup/firm.tsx",
  ]);
  for (const { file, text } of uses) {
    // The Email part of the invitation card gets the hook of the card, and the staff form keeps its element too.
    if (!file.endsWith("join-by-email.tsx")) assert.match(text, /= ?useShownTerms(?:<PartnerTextRefusal>)?\(/, file);
    assert.match(text, /ref=\{terms\.ref\}|\{ ref: termsRef \} = terms;/, file); assert.match(text, /terms\.send\(\(\) ?=> ?\w+\(/, file);
    for (const tag of text.match(/<LegalConsentCheckbox\b[^>]*/g) ?? []) {
      // The card on a phone sends its tick through the LINE join, which compares what it showed itself.
      assert.match(tag, file.endsWith("invite-accept.tsx") && tag.includes("checked={portal}") ? /shown=\{null\}/ : /shown=\{terms\.shown\}/, file);
    }
  }
  assert.equal(sources.flatMap(({ text }) => text.match(/shown=\{null\}/g) ?? []).length, 1);
});

test("guard: every server entry that reads one of the two ticks compares the texts", () => {
  // Other questions with a field of the same name: the ID photo and the tenant's own data.
  const elsewhere = ["src/server/actions.ts", "src/server/shown-terms.ts"];
  const checked: string[] = [];
  for (const { file, text } of sources) {
    if (elsewhere.includes(file) || !text.includes('"consent"') && !text.includes('"partnerConsent"')) continue;
    ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true).forEachChild(node => {
      if (!ts.isFunctionDeclaration(node) || !/\b\w+\.get\("(?:consent|partnerConsent)"\)/.test(node.getText())) return;
      const name = node.name!.text, body = node.getText();
      if (/^src\/components\//.test(file)) return; // the form itself, above
      // `actionAccept` is the older join: it records no acceptance, /consent/portal follows.
      if (name === "actionAccept") return;
      assert.match(body, /await refuseOtherTerms\(|get\(SHOWN_PRIVACY_FIELD\)/, `${file} ${name}`);
      checked.push(name);
    });
  }
  assert.deepEqual(checked.sort(), ["actionAcceptInviteV3", "actionAcceptPortalConsent", "actionAcceptReconsent", "actionCreateFirm", "actionSetSignupPassword", "actionStartSignup", "createFirmV3", "startSignupV3", "submitPartnerConsent"]);
  assert.deepEqual(sources.filter(({ text }) => /\bacceptInviteV3Core\(formData/.test(text) && !/export async function acceptInviteV3Core/.test(text)).map(({ file }) => file), ["src/server/auth-actions.ts"]);
  assert.match(readFileSync("src/server/auth-actions.ts", "utf8"), /actionAcceptInviteV3\([^]*?refuseOtherTerms\([^]*?acceptInviteV3Core\(formData/);
});

// ---- what the page says ----
test("the sentences: each text by its own name, in both languages, and only the current ones", () => {
  assert.deepEqual([zh.i_terms_changed_both, zh.i_terms_changed_terms, zh.i_terms_changed_privacy, zh.i_terms_changed_unknown, partnerConsentStrings["zh-TW"].changed, partnerConsentStrings["zh-TW"].unnamed], [
    "《服務條款》或《隱私權政策》已更新，因此尚未儲存你的同意。請重新閱讀後再勾選。", "《服務條款》已更新，因此尚未儲存你的同意。請重新閱讀後再勾選。",
    "《隱私權政策》已更新，因此尚未儲存你的同意。請重新閱讀後再勾選。", "尚未儲存你的同意。請閱讀《服務條款》與《隱私權政策》後再勾選。",
    "《隱私權政策》已更新，因此尚未儲存你的同意。請重新閱讀後再勾選兩個方框。", "尚未儲存你的同意。請閱讀《隱私權政策》後，再勾選兩項確認。"]);
  assert.deepEqual([en.i_terms_changed_both, en.i_terms_changed_terms, en.i_terms_changed_privacy, en.i_terms_changed_unknown, partnerConsentStrings.en.changed, partnerConsentStrings.en.unnamed], [
    "The Terms of Service or the Privacy Policy have been updated, so your agreement wasn't saved. Please read them again, then check the box.",
    "The Terms of Service have been updated, so your agreement wasn't saved. Please read them again, then check the box.",
    "The Privacy Policy has been updated, so your agreement wasn't saved. Please read it again, then check the box.",
    "Your agreement wasn't saved. Please read the Terms of Service and the Privacy Policy, then check the box.",
    "The Privacy Policy has been updated, so your agreement wasn't saved. Please read it again, then check both boxes.",
    "Your agreement wasn't saved. Please read the Privacy Policy, then check both boxes."]);
});

test("a page that was opened again says that nothing was saved, not that a text changed; empty tick, links, current checksum", async () => {
  const page = renderToStaticMarkup(<ConsentGateForm shown={current} action={async () => {}} variant="service" next="/m" error="terms" titleKey="i_reconsent_title" />);
  assert.ok(page.includes(zh.i_terms_changed_unknown)); assert.ok(!page.includes(zh.i_reconsent_error)); assert.ok(!page.includes("已更新"));
  assert.ok(page.includes(`name="shownTerms" value="${current}"`)); assert.match(page, /href="\/terms"/); assert.match(page, /href="\/privacy"/);
  assert.doesNotMatch(page, /checked=""/);
  const documents = (await verifiedPartnerDocuments("en", partnerTestRuntime()))!;
  const screen = (error?: string) => renderToStaticMarkup(<PartnerConsentScreen locale="en" documents={documents} admin name="Mei" action={async () => {}} logout={async () => {}} error={error} />);
  assert.match(screen("terms"), /data-testid="terms-changed"/); assert.doesNotMatch(screen("terms"), /has been updated/); assert.doesNotMatch(screen(), /terms-changed/);
  assert.ok(!screen("terms").includes(partnerConsentStrings.en.required), "one sentence, not two");
  assert.ok(screen().includes(`name="shownPrivacy" value="${documents[0].sha256}"`));
});

// ---- a page of an earlier release ----
/** The request as React's own client writes it: a form's fields get a number in front, other values are JSON. */
Object.assign(globalThis, { __webpack_require__: Object.assign(() => {}, { u: () => "" }) }); // the client expects a bundler
const { encodeReply } = createRequire(import.meta.url)("next/dist/compiled/react-server-dom-webpack/client.browser") as { encodeReply(args: unknown[]): Promise<string | FormData> };
const post = async (path: string, ...args: unknown[]) => {
  const body = await encodeReply(args), plain = new Request("https://app.test/", { method: "POST", body }), bytes = await plain.clone().arrayBuffer();
  return new Request(`https://app.test${path}`, { method: "POST", body: bytes, headers: { "next-action": "4".repeat(42),
    "content-type": plain.headers.get("content-type")!, "content-length": String(bytes.byteLength) } });
};
const unknownAction = () => new Response("Server action not found.", { status: 404, headers: { "x-nextjs-action-not-found": "1", "content-type": "text/plain" } });
const same = async (request: Request, response = unknownAction()) => assert.ok(await staleForms(async () => response)(request, {}, {}) === response, "another answer than the server's");
const TICKS = { consent: "on" }, BOTH = { partnerConsent: "on", partnerAuthority: "on" };
/** Every form that accepts a text, with what it sends. The two 3.0 sign-up forms also send their last answer. */
const ACCEPTING: [path: string, args: unknown[]][] = [
  ["/signup", [form({ email: "a@example.test", password: "Fresh1234", ...TICKS })]],
  ["/signup", ["", form({ email: "a@example.test", password: "Fresh1234", ...TICKS })]],
  ["/signup/firm?error=consent", [form({ kind: "firm", name: "North", ...BOTH })]],
  ["/signup/firm", ["", form({ name: "North", ...BOTH })]],
  ["/consent?next=%2Fm", [form({ next: "/m", ...TICKS })]],
  ["/consent/portal?next=%2Ft&v=3", [form({ next: "/t", v: "3", ...TICKS })]],
  // From a reminder's link: the bill's own address stays the way on.
  ["/consent/portal?next=%2Ft%2Fpay%3Flease%3D1%26via%3Dn", [form({ next: "/t/pay?lease=1&via=n", ...TICKS })]],
  ["/accept/abc?mode=create", [form({ token: "abc", mode: "create", ...TICKS })]],
  ["/partner-consent", [form({ consenterName: "Mei", ...BOTH })]],
];

test("a form with a tick that doesn't name its text ends in the same page, loaded anew, not in an error", async () => {
  for (const [path, args] of ACCEPTING) {
    const answer = await staleForms(async () => unknownAction())(await post(path, ...args), {}, {});
    const [to, how] = answer.headers.get("x-action-redirect")!.split(";"), was = new URL(path, "https://app.test"), url = new URL(to, was);
    assert.deepEqual([answer.status, how, url.pathname, url.searchParams.get("error"), url.searchParams.get("next")], [303, "replace", was.pathname, "terms", was.searchParams.get("next")]);
    assert.deepEqual([answer.headers.get("x-nextjs-action-not-found"), answer.headers.get("content-type"), await answer.text()], [null, null, ""]);
  }
});

test("checking a partner code on the sign-up page gets the server's own answer", async () => {
  await same(await post("/signup", "FRIEND"));
  await same(await post("/signup", "consent")); // whatever is typed as the code
});

test("signing in on an invitation gets the server's own answer", async () => {
  await same(await post("/accept/abc", form({ token: "abc", mode: "signin", email: "a@example.test", password: "Fresh1234" })));
  await same(await post("/accept/abc", form({ token: "abc", mode: "signin", email: "consent", lineReturn: "partnerConsent" })));
});

test("signing out on the company's confirmation gets the server's own answer", async () => {
  await same(await post("/partner-consent", new FormData()));
  await same(await post("/partner-consent"));
});

test("a form that names its text handles an unknown answer itself; all other answers go through untouched", async () => {
  for (const [path, args] of ACCEPTING) {
    const named = args.at(-1) as FormData, data = new FormData();
    data.set(named.has("consent") ? lib.SHOWN_TERMS_FIELD : lib.SHOWN_PRIVACY_FIELD, current);
    for (const [name, value] of named) data.set(name, value);
    await same(await post(path, ...args.slice(0, -1), data));
  }
  await same(await post("/m/leases", form(TICKS)));
  await same(await post("/join", form(TICKS)));
  await same(new Request("https://app.test/consent"), new Response("page"));
  await same(await post("/consent", form(TICKS)), new Response("flight", { headers: { "x-action-redirect": "/m;push" } }));
  await same(await post("/consent", form(TICKS)), new Response("flight", { headers: { "x-action-redirect": "/consent?next=%2Fm&error=consent;push" } }));
});

test("the page is loaded anew when the text it had shown is unknown; cookies stay", async () => {
  const headers = new Headers({ "x-action-redirect": "/consent?next=%2Fm&error=terms;push", "content-type": "text/x-component" });
  headers.append("set-cookie", "a=1"); headers.append("set-cookie", "b=2");
  const answer = await staleForms(async () => new Response("flight", { status: 303, headers }))(await post("/consent", form(TICKS)), {}, {});
  assert.deepEqual([answer.headers.get("x-action-redirect"), answer.headers.get("content-type"), answer.headers.getSetCookie(), await answer.text()],
    ["/consent?next=%2Fm&error=terms;push", null, ["a=1", "b=2"], ""]);
});
