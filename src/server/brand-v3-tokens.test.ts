import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import postcss from "postcss";
import tokens from "../brand/v3/tokens.json";
import v2 from "../brand/v2/tokens.json";

const css = readFileSync("public/brand/v3/theme.css", "utf8");
const tree = postcss.parse(css);
const scope = 'html[data-brand="v2"][data-brand-v3]';

test("D2 / PLT-47: body, table data and controls use the v3 root rem scale outside the kit", () => {
  assert.match(readFileSync("public/brand/v3/shell.css", "utf8"), /@import url\("\.\/data-tokens\.css"\)/);
  const scale = postcss.parse(readFileSync("public/brand/v3/data-tokens.css", "utf8"));
  const value = (selector: string, property: string) => {
    let result: string | undefined;
    for (const sheet of [tree, scale]) sheet.walkRules(rule => {
      if (rule.selectors.includes(scope + selector)) rule.walkDecls(property, d => { result = d.value; });
    });
    return result;
  };
  assert.equal(value("", "--fs-body"), "1rem");
  assert.equal(value("", "--fs-small"), ".875rem");
  assert.equal(value("", "--fs-caption"), ".75rem");
  for (const target of ["", " body", " table", " .btn"]) assert.equal(value(target, "font-size"), "var(--fs-body)", target);
  for (const target of [" th", " label", " .small"]) assert.equal(value(target, "font-size"), "var(--fs-small)", target);
  assert.equal(value(" .caption", "font-size"), "var(--fs-caption)");
  for (const target of [" input", " select", " textarea"]) assert.equal(value(target, "font-size"), "max(16px, var(--fs-body))", target);
});

test("TEN-54 / TEN-52 / O-RPT: padded manager lead and navy disclosure on both tenant pages", () => {
  const lead = new Map<string, string>();
  tree.walkRules(rule => {
    if (rule.selectors.includes(scope + " .v3-lead") && rule.parent?.type === "root") {
      rule.walkDecls(d => { lead.set(d.prop, d.value); });
    }
  });
  assert.equal(lead.get("border-radius"), "var(--r-lg)");
  assert.equal(lead.get("padding"), "20px");
  const tenant = postcss.parse(readFileSync("public/brand/v3/tenant.css", "utf8"));
  for (const page of ["home", "pay"]) {
    let ink: string | undefined;
    tenant.walkRules(rule => {
      if (rule.selectors.includes(scope + " .v3-tenant-" + page + " .t-bill-detail summary")) {
        rule.walkDecls("color", d => { ink = d.value; });
      }
    });
    assert.equal(ink, "var(--c-primary)", page);
  }
});

// Design 12/21. Match the complete gated selector so a v2 rule cannot satisfy a v3 pin.
function scopedValue(sheet: string, selector: string, property: string) {
  let value: string | undefined;
  postcss.parse(readFileSync(`public/brand/v3/${sheet}.css`, "utf8")).walkRules(rule => {
    if (rule.selectors.includes(`${scope} ${selector}`)) rule.walkDecls(property, d => { value = d.value; });
  });
  return value;
}

test("MGT-125 / MGT-142 / MGT-180: standalone controls and tile values use navy, inline links retain brand ink", () => {
  for (const [sheet, selector] of [
    ["today", ".v3-today-snooze .v3-today-snooze-later"],
    ["today", ".v3-today-monthly .v3-today-bills a"],
    ["today", ".v3-today-interim .kpi .val"],
    ["invite-card", ":is(.v3-invite,.v3-invite-inline) button.v3-invite-text"],
    ["lease-page", ".v3-lease-more > summary"],
  ]) assert.equal(scopedValue(sheet, selector, "color"), "var(--c-primary)", selector);
  assert.equal(scopedValue("today", ".v3-today a", "color"), "var(--c-brand-ink)");
});

test("O-RPT: the formula shares the statement body inset only in the v3 owner report", () => {
  assert.equal(scopedValue("theme", '.v3-owner-report [data-testid="statement-formula"]', "padding-inline"), "var(--sp-4, 16px)");
});

test("PLT-47-AC1 / PLT-50-AC2: every v3 delta token is present and exact; unchanged tokens stay inherited", () => {
  const expected = Object.fromEntries([tokens.color, tokens.radius].flatMap(group =>
    Object.entries(group).map(([name, token]) => {
      assert.equal(token.css, `var(--${name})`);
      return [`--${name}`, token.value];
    })));
  assert.equal(tokens.$schema, v2.$schema);
  const found: Record<string, string> = {};
  tree.walkRules(scope, rule => { rule.walkDecls(d => { found[d.prop] = d.value; }); });
  for (const [name, value] of Object.entries(expected)) assert.equal(found[name], value, name);
  tree.walkDecls(d => {
    if (d.prop in expected) assert.equal(d.value, expected[d.prop], d.prop);
    if (/^--(?:c-primary|c-brand|c-success|c-danger|c-info|font|fs-|sp-|shadow)/.test(d.prop)) {
      assert.fail(`unchanged token redeclared: ${d.prop}`);
    }
  });
  assert.equal(tokens.color["c-bg"].value, "#F6F3EE");
  assert.equal(tokens.color["c-text-3"].value, "#5F6978");
  assert.equal(tokens.color["c-warning"].value, "#8A560C");
});

test("PLT-46-AC1 / PLT-47-AC4: all style selectors, including media rules, are v3 scoped and flat fills only", () => {
  let count = 0;
  tree.walkRules(rule => {
    if (rule.parent?.type === "atrule" && rule.parent.name === "keyframes") {
      assert.equal(rule.parent.params, "v3-tick");
      return;
    }
    for (const selector of rule.selectors) assert.ok(selector.startsWith(scope), selector);
    count++;
  });
  assert.ok(count > 30);
  assert.doesNotMatch(css, /gradient\(/i);
  // A flat v3 file must also clear the gradients inherited from these v2 surfaces.
  const knownGradientRoots = [".idv-watermark", ".rich", ".shot"];
  const covered = new Set<string>();
  const inherited = postcss.parse(readFileSync("src/app/globals.css", "utf8"));
  inherited.walkRules(rule => {
    if (!rule.nodes.some(node => node.type === "decl" && /gradient\(/i.test(node.value))) return;
    for (const selector of rule.selectors) {
      const root = knownGradientRoots.find(root => selector === root || selector.startsWith(`${root} `));
      if (!root) continue;
      covered.add(root);
      let clearsGradient = false;
      tree.walkRules(override => {
        if (!override.selectors.includes(`${scope} ${selector}`)) return;
        override.walkDecls(d => {
          if (d.prop === "background" || d.prop === "background-image") {
            clearsGradient = !/gradient\(|\b(?:inherit|revert(?:-layer)?)\b/i.test(d.value);
          }
        });
      });
      assert.ok(clearsGradient, `inherited gradient needs a v3 override: ${selector}`);
    }
  });
  assert.deepEqual([...covered].sort(), [...knownGradientRoots].sort());
  assert.doesNotMatch(css, /@import|url\(["']?https?:/i);
});

test("PLT-47-AC1…AC3 / PLT-50-AC4: buttons, row actions, focus, sand header and status masks have scoped rules", () => {
  const rules = new Map<string, string>();
  tree.walkRules(rule => { rules.set(rule.selector, rule.toString()); });
  assert.match(rules.get(`${scope} .btn`)!, /min-height: 44px/);
  assert.match(rules.get(`${scope} .btn`)!, /border-radius: var\(--r-btn\)/);
  assert.match(rules.get(`${scope} :is(table, li, [role="row"], .list-row) .btn.pri`)!, /background: var\(--c-surface\)/);
  assert.match(rules.get(`${scope} .btn.pri:focus-visible`)!, /outline: 2px solid #fff; outline-offset: -4px/);
  assert.match(rules.get(`${scope} .ph`)!, /background: var\(--c-tint-soft\)/);
  for (const status of ["ok", "warn", "bad"]) {
    assert.match(rules.get(`${scope} .pill.${status}::before`)!, /mask: url/);
  }
});

test("Design N7 / MGT-169, MGT-136, MGT-125: each payment history control uses navy", () => {
  for (const [sheet, selector] of [
    ["mgt169", ".v3-r169-history-link"],
    ["money", '.v3-money [data-testid="money-bill-history-link"]'],
    ["lease-end", ".v3-money-lease-actions .btn.txt"],
  ]) assert.equal(scopedValue(sheet, selector, "color"), "var(--c-primary)", selector);
});

test("Design N3–5: long money and currency stay intact with local overflow containment", () => {
  for (const selector of [".v3-finance-value", ".v3-rent-preview .v3-currency", "table.t td.num"]) {
    assert.equal(scopedValue("theme", selector, "white-space"), "nowrap", selector);
  }
  for (const selector of [".v3-finance-value", ".v3-rent-preview", ".v3-statement-preview"]) {
    assert.equal(scopedValue("theme", selector, "overflow-x"), "auto", selector);
  }
});
