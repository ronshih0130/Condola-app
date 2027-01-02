import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ShellV3, type ShellV3Props } from "../components/v3/shell/shared-shell";
import { BrandV4FrameProvider } from "../components/brand-v4-frame";
import { brandV3Copy } from "../i18n/lanes/brand-v3";

(globalThis as { React?: typeof React }).React = React;
const company = "安居物業管理顧問股份有限公司";
const lines = { m: `${company}｜陳怡君（管理員）`, o: `陳美惠 你好｜管理方：${company}`, v: `順發水電 你好｜管理方：${company}`, t: "林家豪 你好｜永和中正路公寓 3A" };
const shell = (party: ShellV3Props["party"], on: boolean, more: Partial<ShellV3Props> = {}) => {
  const node = <ShellV3 areas={[]} tabs={[]} path="/" moreOn={false} locale="zh-TW" name="陳" party={party} brand="租多啦・管理方" context={lines[party]} company={company} title="首頁" menuContext="" {...more}>頁面</ShellV3>;
  return renderToStaticMarkup(on ? <BrandV4FrameProvider>{node}</BrandV4FrameProvider> : node);
};
const parts = (html: string) => ({ phone: html.slice(html.indexOf("<header"), html.indexOf("</header>")), menu: html.slice(html.indexOf("<aside"), html.indexOf("</aside>")) });

test("BRAND_V4_LOGO: the logo with the role in the header and the menu, for all four roles; the company's name stands out", () => {
  for (const party of ["m", "o", "v", "t"] as const) for (const locale of ["zh-TW", "en"] as const) {
    const { phone, menu } = parts(shell(party, true, { locale }));
    const mark = `<div class="wm b4-mark"><img src="/brand/v2/logo/lockup_${locale === "en" ? "en" : "zh"}_color.svg" alt="${locale === "en" ? "Condola" : "租多啦"}"`;
    for (const part of [phone, menu]) {
      assert.ok(part.includes(mark), `${party} ${locale}`); assert.ok(part.includes(`<span>${brandV3Copy(locale)[party]}</span></div>`));
      assert.doesNotMatch(part, /租多啦・/, "the name isn't there twice");
    }
    assert.equal(phone.replace(/<[^>]*>/g, "").includes(lines[party]), true, "the line below keeps its words");
    assert.equal(phone.includes(`<b>${company}</b>`), party !== "t");
    assert.ok(menu.includes(party === "m" ? `<div class="cap"><b>${company}</b></div>` : party === "t" ? `<div class="cap">${lines.t}</div>` : `<b>${company}</b></div>`));
  }
  // A company called like the person: the company is marked, not the person. No name at all: today's line.
  assert.ok(parts(shell("m", true, { company: "陳怡君", context: "陳怡君｜陳怡君（管理員）" })).phone.includes("<b>陳怡君</b>｜陳怡君（管理員）"));
  assert.ok(parts(shell("v", true, { company: "順發", context: "順發 你好｜管理方：順發" })).phone.includes("順發 你好｜管理方：<b>順發</b>"));
  assert.ok(parts(shell("m", true, { company: " ", canSwitchCompany: true })).menu.includes(`${lines.m}<span aria-hidden="true"> ▾</span></button>`));
  // More than one company: the same button in the same place.
  const { menu } = parts(shell("m", true, { canSwitchCompany: true }));
  assert.match(menu, /<button type="button" class="cap shell-context" data-testid="org-switch"[^>]*><b>[^<]*<\/b><span aria-hidden="true"> ▾<\/span><\/button>/);
});

test("without the 4.0 switch the words stay", () => {
  for (const party of ["m", "o", "v", "t"] as const) {
    const html = shell(party, false);
    assert.equal(html.split('<div class="wm">租多啦・管理方</div>').length, 3); assert.doesNotMatch(html, /b4-|lockup|<b>/);
  }
});
