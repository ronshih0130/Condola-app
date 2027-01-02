// Brand 4.0 on the pages after LINE: another drawing of the same card. For every other company the text stays byte for byte.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Client } from "pg";
import { inviteJoinPanel } from "./line/invite-join-panel";
import { joinLookOn } from "./line/login-link";

type Config = Parameters<typeof inviteJoinPanel>[0];
const phone = "line-" + "a".repeat(24);
/** Every state of the file, for tenant and owner, with and without a company, a place and the address of a phone's invitation. */
function joinStates() {
  const all: { name: string; config: Config }[] = [];
  for (const flow of [undefined, "x".repeat(43), phone]) for (const persona of ["tenant", "owner"] as const) for (const company of [undefined, "安居<b>&\"物業"])
    for (const joinIdentity of [undefined, "信義路 2 樓", ["甲", "乙"]]) {
      const base = { flow, persona, company, joinIdentity, shownTerms: "a.b", verified: true, lineJoin: true as const };
      const add = (name: string, more: object) => all.push({ name, config: { ...base, ...more } as Config });
      add("dead", { joinDead: true }); add("contact company", { joinContactCompany: true }); add("staff's LINE", { joinContactCompany: true, joinStaffLine: true });
      add("expired", { joinExpired: true }); add("waiting", { verified: false }); add("last step", { joinWithoutCredentials: true }); add("ticked before", { joinWithoutCredentials: true, joinTicked: true });
      for (const state of ["send", "code", "code_wrong", "code_expired", "code_locked", "send_locked"]) for (const requiresTotp of [false, true]) for (const resendBlocked of [false, true])
        add(`email ${state}`, { emailCode: { state, maskedEmail: "l•••n@example.test", requiresTotp, resendBlocked, resendAt: 0 } });
    }
  return all;
}

/** PLT-74 ends the consent after its first sentence. Here the second is put back, so this file compares with the text of before either way. */
const fullConsent = (html: string) => html.replace(/並接收通知。(?!仍可使用 Email 復原帳號。)/g, "並接收通知。仍可使用 Email 復原帳號。")
  .replace(/receive its notifications\.(?! Email recovery remains available\.)/g, "receive its notifications. Email recovery remains available.");

test("without Brand 4.0 every state is byte for byte the text of before", () => {
  const hash = createHash("sha256");
  let count = 0;
  for (const locale of ["zh-TW", "en"] as const) for (const { config } of joinStates()) { hash.update(fullConsent(inviteJoinPanel(config, locale) ?? "null")); count++; }
  assert.equal(count, 2232);
  // Taken from the file at main 302b9ea3e, before the 4.0 look existed.
  assert.equal(hash.digest("hex"), "35ca59bae73545e380d8c111d7ff4263b3deab8ae6bd523e9903eeb6fb2676b5");
});

/** PLT-74 (Ron, 2026-12-28, "Remove it"): the consent is this one sentence, in zh-TW and in English, in 3.0 and in 4.0. The sentences
 * are written out here and not read from the copy: fullConsent above puts the second sentence back before it compares, so the test
 * above stays green when one look, or both together, go back to the two sentences. This one doesn't. */
const CONSENT = { "zh-TW": "我同意將 LINE 帳號綁定至此公司的聯絡人並接收通知。", en: "I agree to link my LINE account to this company's contact and receive its notifications." } as const;
const CONSENT_BEFORE = { "zh-TW": "仍可使用 Email 復原帳號", en: "Email recovery remains available" } as const;
const consents = (html: string) => [...html.matchAll(/<input type="checkbox" name="consent" required>(?:<span>)?([^<]*)/g)].map(found => found[1].replace(/&#0?39;|&#x27;|&apos;/gi, "'"));

test("PLT-74: the consent is the one approved sentence, in both languages and in both looks", () => {
  for (const locale of ["zh-TW", "en"] as const) {
    const asked = { "3.0": 0, "4.0": 0 };
    for (const { name, config } of joinStates()) for (const look of ["3.0", "4.0"] as const) {
      const html = inviteJoinPanel(look === "4.0" ? { ...config, brandV4: true } : config, locale)!, label = `${locale} ${look} ${name}`;
      const shown = consents(html);
      assert.equal(shown.length, html.split('name="consent"').length - 1, `${label}: every consent box is read`);
      for (const text of shown) assert.equal(text, CONSENT[locale], label);
      assert.ok(!html.includes(CONSENT_BEFORE[locale]), `${label}: the second sentence is gone`);
      asked[look] += shown.length;
    }
    assert.ok(asked["3.0"] > 0, `${locale}: the consent is asked in 3.0`);
    assert.equal(asked["4.0"], asked["3.0"], `${locale}: and as often in 4.0`);
  }
  // The helper above must not be what makes this pass: it changes a text, this test reads the page as it is.
  assert.notEqual(fullConsent(CONSENT["zh-TW"]), CONSENT["zh-TW"]); assert.notEqual(fullConsent(CONSENT.en), CONSENT.en);
});

/** What the page's script and the server's answer rest on: every element with an id, a field name or a way out, with all it carries but its class. */
const parts = (html: string) => [...html.matchAll(/<(?!link)([a-z0-9]+)((?:\s[^<>]*)?)>/g)]
  .map(([, tag, attributes]) => tag + attributes.replace(/ class="[^"]*"/, "").replace(/\s+/g, " ")).filter(part => / (id|name|href|data-testid)=/.test(part));
const words = (html: string) => html.replace(/<[^>]*>/g, "\n").split("\n").map(text => text.trim()).filter(Boolean);

test("Brand 4.0 changes the drawing only: the same elements, fields, order and sentences", () => {
  for (const locale of ["zh-TW", "en"] as const) for (const { name, config } of joinStates()) {
    const old = inviteJoinPanel(config, locale)!, now = inviteJoinPanel({ ...config, brandV4: true }, locale)!, label = `${locale} ${name}`;
    assert.deepEqual(parts(now), parts(old), label);
    const before = words(old).map(text => text.replace(/^(租客|屋主)・/, "$1，").replace(/^(Tenant|Owner) · /, "$1, ")), after = words(now);
    // The logo in place of the wordmark, said once, and the line beside it in 3.0 only repeats who invites.
    const context = locale === "en" ? `Invitation from ${config.company ? "安居&lt;b&gt;&amp;&quot;物業" : ""}`.trim() : `${config.company ? "安居&lt;b&gt;&amp;&quot;物業" : ""}邀請你`;
    const brand = locale === "en" ? "Condola" : "租多啦";
    assert.deepEqual(after, before.filter(text => text !== brand && text !== context), label);
    assert.deepEqual([...now.matchAll(/<img [^>]*alt="([^"]*)"/g)].map(image => image[1]), [brand], label);
    assert.doesNotMatch(now, /inv-v3|plt59-join"|plt59-(note|error|text)"|brand\/v3|href="\/line-join\.css/, label);
    assert.doesNotMatch(now, / style=|<script/, `${label}: the page allows neither`);
  }
});

test("a dead invitation follows the site-wide switch, and nothing else does", () => {
  const before = process.env.BRAND_V4_PUBLIC;
  try {
    for (const { name, config } of joinStates()) {
      delete process.env.BRAND_V4_PUBLIC;
      const off = inviteJoinPanel(config, "zh-TW")!, drawn = inviteJoinPanel({ ...config, brandV4: true }, "zh-TW")!;
      process.env.BRAND_V4_PUBLIC = "true";
      assert.equal(inviteJoinPanel(config, "zh-TW"), name === "dead" ? drawn : off, name);
    }
  } finally { if (before === undefined) delete process.env.BRAND_V4_PUBLIC; else process.env.BRAND_V4_PUBLIC = before; }
});

test("every 4.0 class of these pages has a rule, and what the script hides stays hidden", () => {
  const sheets = ["components", "line-join"].map(name => readFileSync(`public/brand/v4/${name}.css`, "utf8")).join("\n");
  const used = new Set(joinStates().flatMap(({ config }) => [...inviteJoinPanel({ ...config, brandV4: true }, "zh-TW")!.matchAll(/class="([^"]*)"/g)].flatMap(([, names]) => names.split(" "))));
  for (const name of used) if (name.startsWith("b4-")) assert.ok(new RegExp(`\\.${name}(?![\\w-])`).test(sheets), name);
  assert.match(sheets, /\.b4-line \[hidden\] \{ display:none !important; \}/);
  // The script writes this class itself when the way by Email comes with the answer.
  assert.match(readFileSync("public/line-bootstrap.js", "utf8"), /way\.className = "inv-v3-btn pri"/);
  assert.match(sheets, /\.b4-line \.inv-v3-btn\.pri \{/);
});

test("the look follows the invitation's company, and only on top of Brand 3.0", async () => {
  const seen: unknown[][] = [];
  const ask = (row?: object) => joinLookOn({ query: async (_sql: string, values: unknown[]) => { seen.push(values); return { rows: row ? [row] : [] }; } } as unknown as Client, "hash");
  assert.deepEqual(await ask({ v2: true, v3: true, v4: true }), { brandV4: true });
  for (const row of [undefined, {}, { v2: true, v3: true }, { v2: true, v3: true, v4: false }, { v2: true, v3: true, v4: "true" }, { v2: true, v3: false, v4: true }]) assert.deepEqual(await ask(row), {});
  assert.deepEqual(seen[0], ["hash"]);
});
