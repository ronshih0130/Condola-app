import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import postcss from "postcss";
import tokens from "../brand/v4/tokens.json";
import { attachBrandV4, BRAND_V4_STYLES, brandRoot } from "../lib/brand-root";
import { brandV4EnabledForOrg, brandV4PublicEnabled, brandV4PublicPath } from "./brand-v4";

// Brand 4.0 step 0 (hub 07-brand/brand-4.0/README.md 「怎麼逐步替換」 0): both switches default OFF.
test("brand_v4 needs an organization, effective brand_v3 and the exact JSON boolean true", async () => {
  for (const org of [undefined, null, "", "org-a"]) for (const v3 of [false, true]) {
    for (const flag of [undefined, null, false, "true", "false", 0, 1, {}, [], true]) {
      let reads = 0;
      const on = await brandV4EnabledForOrg(org, async id => { assert.equal(id, "org-a"); reads++; return flag; }, async () => v3);
      assert.equal(on, Boolean(org) && v3 && flag === true);
      assert.equal(reads, org && v3 ? 1 : 0, "the flag is read only when 3.0 is on");
    }
  }
  const fail = async () => { throw new Error("lookup failed"); };
  assert.equal(await brandV4EnabledForOrg("org-a", fail, async () => true), false);
  assert.equal(await brandV4EnabledForOrg("org-a", async () => true, fail), false);
});

test("BRAND_V4_PUBLIC is exactly true, and covers only sign-in, sign-up and password pages", () => {
  for (const value of [undefined, "", "false", "1", "TRUE", "true "]) assert.equal(brandV4PublicEnabled({ BRAND_V4_PUBLIC: value }), false);
  assert.equal(brandV4PublicEnabled({ BRAND_V4_PUBLIC: "true" }), true);
  for (const path of ["/login", "/signup", "/signup/firm", "/forgot", "/reset", "/reset/token", "/consent"]) assert.equal(brandV4PublicPath(path), true, path);
  for (const path of ["", "/", "/m", "/t", "/o", "/loginx", "/accept/token", "/v/token", "/s/token", "/join", "/consent/portal", "/consents", "/terms", "/privacy", "/pricing"]) assert.equal(brandV4PublicPath(path), false, path);
});

// Spec-Change: Ron 2026-12-22 「可以開」, staging only (hub DECISIONS.md). It was set nowhere before.
test("BRAND_V4_PUBLIC is on in staging and absent from production and every other Worker environment", () => {
  const raw = readFileSync("wrangler.jsonc", "utf8"), { config, error } = ts.parseConfigFileTextToJson("wrangler.jsonc", raw);
  assert.equal(error, undefined);
  const { staging, production, ...others } = config.env;
  assert.equal(staging.vars.BRAND_V4_PUBLIC, "true");
  assert.equal(production.vars.CONDOLA_ENV, "production");
  for (const [name, worker] of Object.entries({ "top level": config, production, ...others })) {
    const vars = (worker as { vars?: Record<string, string> }).vars ?? {};
    assert.equal("BRAND_V4_PUBLIC" in vars, false, name);
    assert.equal(brandV4PublicEnabled(vars), false, name);
  }
  assert.equal(raw.match(/BRAND_V4/g)?.length, 1, "set once");
});

test("OFF keeps the 3.0 and 2.0 document exactly; ON adds the 4.0 sheets last", () => {
  for (const v2 of [false, true]) for (const v3 of [false, true]) {
    const off = brandRoot({ v2, v3 }), on = attachBrandV4(brandRoot({ v2, v3 }));
    assert.equal("data-brand-v4" in off.attributes, false);
    assert.equal(off.stylesheets.some(sheet => sheet.includes("/v4/")), false);
    if (!v2) assert.deepEqual(on, off, "4.0 never attaches without the 2.0 base");
    else {
      assert.deepEqual(on.stylesheets, [...off.stylesheets, ...BRAND_V4_STYLES]);
      assert.deepEqual(on.attributes, { "data-brand": "v2", "data-brand-v3": "1", "data-brand-v4": "1" });
    }
  }
});

test("every 4.0 rule needs the switch, and the link-page values equal tokens.css", () => {
  for (const sheet of BRAND_V4_STYLES) {
    postcss.parse(readFileSync(`public${sheet}`, "utf8")).walkRules(rule => {
      if (rule.parent?.type === "atrule" && /keyframes$/.test((rule.parent as postcss.AtRule).name)) return;
      for (const selector of rule.selectors) assert.match(selector, /\[data-brand-v4\]|^\.b4\.b4\.b4\.b4/, `${sheet}: ${selector}`);
    });
  }
  const values: Record<string, string> = {};
  const block = postcss.parse(readFileSync("public/brand/v4/tokens.css", "utf8")).nodes.find(node => node.type === "rule");
  assert.ok(block?.type === "rule");
  block.walkDecls(decl => { values[decl.prop] = decl.value; });
  assert.deepEqual(values, tokens);
});

test("amounts and dates stay whole: table text breaks between words only, and the names give way", () => {
  const rules = new Map<string, string>();
  postcss.parse(readFileSync("public/brand/v4/shell.css", "utf8")).walkRules(rule => { rules.set(rule.selector, rule.nodes.map(String).join(";")); });
  const shell = 'html[data-brand="v2"][data-brand-v3][data-brand-v4] .v3-shell .shell-content';
  assert.equal(rules.get(`${shell} table :is(th,td)`), "overflow-wrap:break-word");
  assert.match(rules.get(`${shell} :is(.v3-money-amount,.v3-wide-number,.amount-neg,td.num,.b4-c .a,.b4-c .d)`) ?? "", /white-space:nowrap/);
  assert.equal(rules.get(`${shell} .b4-tb td:nth-child(2)`), "overflow-wrap:anywhere", "the tenant's name");
  assert.equal(rules.get(`${shell} .b4-tb td:first-child`), "min-width:3.4em;overflow-wrap:anywhere", "a room number stays whole, a long room name wraps");
  assert.equal(rules.get(`${shell}:has(.v3-property-new-cta,.v3-imp-bar) .v3-quick-trigger`), "display:none");
  assert.equal(rules.get(`${shell}:has(.v3-ops-layer) .v3-quick-trigger`), "display:none", "no round + over an open panel");
});
