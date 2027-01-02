import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { makeT } from "../i18n";
import { errorText } from "../i18n/errors";
import { joinEmailCopy } from "../i18n/lanes/join-email-code";
import { AuthBrand } from "../components/brand";
import { JoinCodeCard } from "../components/join-code-card";
import { LocaleProvider } from "../components/locale";
import { brandV4PublicEnabled, brandV4PublicPath } from "./brand-v4";

const real = createRequire(import.meta.url);
(globalThis as { React?: typeof React }).React = React;
const shown = `${"a".repeat(64)}.${"b".repeat(64)}`;
const t = makeT("zh-TW");

function load(file: string, mocks: Record<string, unknown>) {
  const path = new URL(file, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const local = createRequire(path);
  const exports = { default: async (): Promise<React.ReactNode> => null };
  new Function("require", "exports", outputText)((name: string) =>
    mocks[name] ?? (name.startsWith("@/") ? real(fileURLToPath(new URL("../" + name.slice(2), import.meta.url))) : local(name)), exports);
  return exports;
}

test("PLT-81 /join uses only the public switch and keeps the old initial markup byte for byte", async () => {
  const reject = () => assert.fail("Initial rendering must not call a join action");
  const team = load("../components/team-join.tsx", {
    "@/server/auth-actions": { actionDescribeTeamJoin: reject, actionResumeTeamJoin: reject, actionAcceptTeamJoin: reject },
  });
  let flag: string | undefined, brandV2 = false, reads = 0;
  const page = load("../app/join/page.tsx", {
    "@/components/team-join": team,
    "@/server/brand-v2": { brandV2Enabled: () => brandV2 },
    "@/server/brand-v4": { brandV4PublicEnabled: () => brandV4PublicEnabled({ BRAND_V4_PUBLIC: flag }) },
    "@/server/shown-terms": { shownTerms: async () => { reads += 1; return shown; } },
  });
  const show = async () => renderToStaticMarkup(<LocaleProvider locale="zh-TW">{await page.default()}</LocaleProvider>);
  assert.equal(brandV4PublicPath("/join"), false);
  for (const enabled of [false, true]) {
    brandV2 = enabled;
    const old = renderToStaticMarkup(<div className="auth-wrap">
      <AuthBrand name={t("i_brand")} v2={brandV2} />
      <div className="card pad"><h1>{t("i_team_join_title")}</h1><p role="status">{t("i_portal_working")}</p></div>
    </div>);
    for (flag of [undefined, "false", "1"]) {
      const html = await show();
      assert.equal(html, old);
      assert.doesNotMatch(html, /class="b4/);
    }
  }
  flag = "true";
  brandV2 = false;
  const html = await show();
  assert.match(html, /class="b4-invite"/);
  // Spec-Change: PLT-81 — the logo stands where the word stood (hub brand-4.0/logo-1229); its name is the same word.
  assert.match(html, /<p class="wm"><img src="\/brand\/v2\/logo\/lockup_zh_color\.svg" alt="租多啦" width="89" height="28"[^>]*><\/p>/);
  assert.match(html, /<h1 class="b4-h1">加入團隊<\/h1>/);
  for (const file of ["components", "bridge", "shell"]) assert.ok(html.includes(`href="/brand/v4/${file}.css"`));
  assert.doesNotMatch(html, /class="auth-wrap"/);
  assert.equal(reads, 7);
});

test("PLT-81 code card has one primary action and places the wrong-code error by the field", () => {
  const copy = joinEmailCopy("zh-TW"), noop = () => {};
  const show = (state: "code" | "code_wrong" | "code_expired", wait = 0) => renderToStaticMarkup(
    <JoinCodeCard look={{ title: "b4-h2", Title: "h2", pri: "b4-btn pri wide", txt: "b4-lk", field: "b4-f", inp: "b4-inp", error: "b4-err", note: "b4-help", actionsAfterSubmit: true }}
      copy={copy} answer={{ step: "code", state, email: "join@example.test", wait }} identity={null} code="" onCode={noop} passwords={null}
      error="" limit="" busy={false} working={t("i_portal_working")} focus={false} onResend={noop} out={{ label: copy.notMine, onClick: noop }} />,
  );
  const waiting = show("code", 42);
  assert.match(waiting, /<p class="b4-help" data-testid="join-code-wait">重新寄送（42 秒後）<\/p>/);
  assert.ok(waiting.indexOf('data-testid="join-code-submit"') < waiting.indexOf('data-testid="join-code-wait"'));
  assert.doesNotMatch(waiting, /data-testid="join-code-resend"/);
  const wrong = show("code_wrong");
  assert.match(wrong, /aria-invalid="true"[^>]*data-testid="join-code-input"[^>]*><\/label><p class="b4-err" role="alert" data-testid="join-code-error"/);
  assert.match(wrong, /class="b4-lk" type="button" data-testid="join-code-resend"/);
  const expired = show("code_expired");
  assert.doesNotMatch(expired, /data-testid="join-code-(input|submit)"/);
  assert.match(expired, /class="b4-btn pri wide" type="button" data-testid="join-code-resend"/);
  for (const html of [waiting, wrong, expired]) assert.equal([...html.matchAll(/class="b4-btn pri wide"/g)].length, 1);
});

test("the joining form says its own sentence for a refused sign-in, in both languages", () => {
  assert.equal(errorText(makeT("zh-TW"), "i_portal_password_wrong"), "密碼不正確。請再試一次。");
  assert.equal(errorText(makeT("en"), "i_portal_password_wrong"), makeT("en")("i_portal_password_wrong"));
  assert.notEqual(makeT("en")("i_portal_password_wrong"), makeT("en")("i_generic"));
});
