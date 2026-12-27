import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { InviteCardV3 } from "../components/v3/m/invite-card";
import { SigningStatus } from "../components/v3/m/leases/esign-views";
import type { Mgt180LineOne } from "../components/v3/m/leases/mgt180-rules";
import { Mgt180BillsCard, Mgt180Header, Mgt180TenantsCard, Mgt180TermsCard } from "../components/v3/m/leases/mgt180-view";
import { LeaseBillsV4, LeaseCancelledV4, LeaseErrorV4, LeaseHeaderV4, LeaseLoadingV4, LeaseTenantsV4, LeaseTermsV4 } from "../components/v4/lease";
import type { Mgt180Lease } from "./mgt180-lease-page";

(globalThis as { React?: typeof React }).React = React;
const html = (node: React.ReactNode) => renderToStaticMarkup(<>{node}</>).replaceAll("<!-- -->", "");
const words = (out: string) => out.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, "|").replace(/[|\s]+/g, "|");
const room = { label: "3A", href: "/m/units/room/r" }, tenant = { name: "林家豪", href: "/m/tenants/c1" };
const head = (over: Partial<Parameters<typeof LeaseHeaderV4>[0]> = {}) => ({ id: "L", title: "示範公寓 3A", urgent: null, tenant, room, menu: [], tabs: ["summary", "pay"], current: "summary", names: ["林家豪"],
  line: { kind: "active", text: "{姓名}住 {房間}，租約到 2027-03-14。" } as Mgt180LineOne, ...over }) as Parameters<typeof LeaseHeaderV4>[0];

test("the first sentence is the heading, with its links and 2027/3/14; the address stands under it", () => {
  const out = html(<LeaseHeaderV4 {...head()} />);
  assert.match(out, /<h1[^>]*><a href="\/m\/tenants\/c1">林家豪<\/a>住 <a href="\/m\/units\/room\/r">3A<\/a>，租約到 2027\/3\/14。<\/h1><p class="b4-m">示範公寓 3A<\/p>/);
  assert.match(html(<LeaseHeaderV4 {...head({ line: { kind: "notSent", text: "此租約尚未送出簽署。" } as Mgt180LineOne })} />), /示範公寓 3A，林家豪/);
  assert.match(html(<LeaseHeaderV4 {...head({ names: ["沈家瑜", "高子翔"] })} />), /示範公寓 3A，沈家瑜、高子翔/, "two tenants: both are named");
  assert.match(html(<LeaseHeaderV4 {...head({ line: null })} />), /<h1[^>]*>示範公寓 3A<\/h1><p class="b4-m">林家豪</, "no sentence: the address is the heading");
});

test("one urgent line, the whole line is the link; the same tabs, one current; no menu button when it is empty", () => {
  const props = head({ urgent: { kind: "overdue", tone: "danger", text: "3A 的 12 月租金逾期未繳。", href: "/m/leases/L?tab=pay#bill-2026-12" } });
  const out = html(<LeaseHeaderV4 {...props} />), old = html(<Mgt180Header {...props} crumb="租約 › 示範公寓・林家豪" />);
  assert.match(out, /<a class="b4-lease-urgent"[^>]* href="\/m\/leases\/L\?tab=pay#bill-2026-12"[^>]*><span class="b4-st danger">3A 的 12 月租金逾期未繳。/);
  const tabs = (s: string) => [...s.matchAll(/data-tab="(\w+)"[^>]*href="([^"]+)"/g)].map(m => m[1] + m[2]);
  assert.deepEqual(tabs(out), tabs(old)); assert.equal(tabs(out).length, 2);
  assert.equal(out.match(/aria-current="page"/g)?.length, 1);
  assert.doesNotMatch(out, /更多/);
  assert.match(html(<LeaseHeaderV4 {...head({ menu: [<span key="m">傳訊息</span>] })} />), /更多[\s\S]*傳訊息/);
});

const lease = { status: "active", startDate: "2026-03-15", endDate: "2027-03-14", rentMinor: "950000", currency: "TWD", rentFrequency: "monthly", dueDay: 5, depositMinor: "1900000", movedOutOn: null, moveOut: { act: true } } as unknown as Mgt180Lease;
test("the terms: every fact and link of 3.0, dates as 2027/3/14, money only when it was read", () => {
  const props = { id: "L", lease, lessor: "屋主陳美玲", room, edit: true, locked: false, depositTab: true };
  const out = html(<LeaseTermsV4 {...props} />), old = html(<Mgt180TermsCard {...props} />);
  const links = (s: string) => [...s.matchAll(/href="([^"]+)"/g)].map(m => m[1]).sort();
  assert.deepEqual(links(out), links(old));
  assert.equal(words(out).replaceAll("2026/3/15", "2026-03-15").replaceAll("2027/3/14", "2027-03-14"), words(old));
  const hidden = html(<LeaseTermsV4 {...props} lease={{ ...lease, rentMinor: "", depositMinor: "" } as Mgt180Lease} edit={false} depositTab={false} locked />);
  assert.doesNotMatch(hidden, /NT\$|edit=terms/);
  assert.match(hidden, /lease-terms-locked/);
});

test("the tenants: name, role, joined and phone exactly where 3.0 shows them", () => {
  const tenants = [{ contactId: "c1", name: "沈家瑜", role: "primary", phone: "+886900000081" }, { contactId: "c2", name: "高子翔", role: "co_tenant", phone: "+886900000082" }] as Parameters<typeof LeaseTenantsV4>[0]["tenants"];
  const out = html(<LeaseTenantsV4 tenants={tenants} joined={new Set(["c1"])} phones change={{ add: <button>新增另一位租客</button>, row: t => t.contactId === "c2" ? { below: <button>移除</button> } : null }} />);
  assert.match(out, /沈家瑜[\s\S]*主要租客[\s\S]*已加入[\s\S]*0900-000-081[\s\S]*高子翔[\s\S]*b4-st warn">尚未加入[\s\S]*移除[\s\S]*新增另一位租客/);
  const accountant = { tenants: tenants.slice(0, 1).map(({ contactId, name, role }) => ({ contactId, name, role })) as typeof tenants, joined: null, phones: false };
  assert.equal(words(html(<LeaseTenantsV4 {...accountant} />)), words(html(<Mgt180TenantsCard {...accountant} />)));
  assert.doesNotMatch(html(<LeaseTenantsV4 {...accountant} />), /已加入|尚未加入|0900/);
});

const bill = (month: string, status: string, over = {}) => ({ month, status, leaseId: "L", currency: "TWD", totalMinor: "950000", confirmedMinor: "0", remainingMinor: "950000", reportId: status === "reported" ? "r1" : null, ...over }) as unknown as Parameters<typeof LeaseBillsV4>[0]["bills"][number];
test("the bills: the same months, words, amounts and links as 3.0; an explanation is not inside a link", () => {
  const props = { id: "L", payRecord: true, signingComplete: true, signingLink: true, bills: [bill("2026-10", "paid"), bill("2026-12", "overdue", { confirmedMinor: "400000", remainingMinor: "550000" }), bill("2026-11", "reported")],
    noReminder: { months: ["2026-12"], notJoined: [], turnedOff: [], noEmail: ["林家豪"], fillHref: "/m/tenants/c1" } as unknown as Parameters<typeof LeaseBillsV4>[0]["noReminder"] };
  const out = html(<LeaseBillsV4 {...props} noReminder={undefined} />), old = html(<Mgt180BillsCard {...props} noReminder={undefined} />);
  const links = (s: string) => [...s.matchAll(/href="([^"]+)"/g)].map(m => m[1]);
  // `bill` lets the money page start its list at a bill that stands after the first fifty, as a row of 今天 does; a report's own panel needs none.
  const found = (s: string) => links(s).map(link => link.replace("#bill-", "&amp;bill=L#bill-"));
  assert.deepEqual(links(out), found(old)); assert.ok(links(out).includes("/m/payments?month=2026-12&amp;tab=all&amp;bill=L#bill-L")); assert.equal(links(out).filter(link => link.includes("&amp;bill=")).length, 2);
  assert.deepEqual(words(out).split("|").sort(), words(old).split("|").sort());
  assert.match(out, /已繳 NT\$4,000・還差 NT\$5,500/);
  const told = html(<LeaseBillsV4 {...props} />);
  assert.deepEqual(links(told), found(html(<Mgt180BillsCard {...props} />)));
  assert.equal(told.match(/林家豪沒有 Email，不會收到繳款提醒。/g)?.length, 1, "only the month that would have been reminded");
  assert.doesNotMatch(told, /<a (?:(?!<\/a>)[\s\S])*bill-no-reminder/, "never inside the month's link");
  for (const complete of [true, false]) assert.equal(words(html(<LeaseBillsV4 {...props} bills={[]} signingComplete={complete} />)), words(html(<Mgt180BillsCard {...props} bills={[]} signingComplete={complete} />)));
});

test("MGT-157-AC15: 繳款 names what was received before a bill was written off, in 4.0 and in 3.0; a stopped month without it stays as it was", () => {
  const stopped = (kind: string, amountMinor: string) => ({ ended: true, endDate: "2026-12-10", stop: { count: 1, amountMinor, kind, items: [{ charge: "rent", kind }] }, bills: [], canStop: false, canVoid: false, counted: false });
  const props = { id: "L", payRecord: true, signingComplete: true, signingLink: true, bills: [bill("2026-11", "stopped", { totalMinor: "400000", confirmedMinor: "400000", remainingMinor: "0", leaseEnd: stopped("written_off", "500000") }),
    bill("2026-10", "stopped", { totalMinor: "0", remainingMinor: "0", leaseEnd: stopped("void", "900000") })] };
  for (const page of [html(<LeaseBillsV4 {...props} />), html(<Mgt180BillsCard {...props} />)]) {
    const [, november, october] = page.split('data-month="');
    assert.match(november, /^2026-11/); assert.match(november, /已轉呆帳/); assert.match(november, /NT\$5,000</); assert.match(november, /data-testid="money-received-amount">已繳 NT\$4,000</); assert.doesNotMatch(november, /還差/);
    assert.match(october, /^2026-10/); assert.match(october, /已作廢/); assert.match(october, /NT\$9,000</); assert.doesNotMatch(october, /money-received-amount|已繳/);
  }
});

test("MGT-157-AC9/AC13: a bill settled from the deposit, and one with a part taken from it, read as in 3.0", () => {
  const props = { id: "L", payRecord: true, signingComplete: true, signingLink: true, bills: [bill("2026-11", "settled", { remainingMinor: "0" }), bill("2026-12", "overdue", { remainingMinor: "450000" })],
    noReminder: { months: ["2026-11"], notJoined: [], turnedOff: [], noEmail: ["林家豪"], fillHref: "/m/tenants/c1" } as unknown as Parameters<typeof LeaseBillsV4>[0]["noReminder"] };
  const out = html(<LeaseBillsV4 {...props} />);
  assert.deepEqual(words(out).split("|").sort(), words(html(<Mgt180BillsCard {...props} />)).split("|").sort());
  assert.match(out, /<span class="b4-st mute">已用押金扣抵<\/span>/); assert.match(out, /<b class="num">NT\$9,500<\/b>/); assert.match(out, /<b class="num">NT\$4,500<\/b>/);
  assert.doesNotMatch(out, /已繳|bill-no-reminder/, "nothing was paid, and nobody is reminded of a settled bill");
});

test("the signing card: the sentence once, and 「重新送出」 only from the panel's button", () => {
  const view = { mode: "online", state: "expired", v3: true, caseId: "c", versionId: "v", pair: "owner_tenant", canVoid: true, selfSign: false, waitingForId: false, halted: null, signBy: "2026-12-20T15:59:59.000Z", signers: [{ role: "tenant", status: "pending", name: "方怡君", userId: "u", contactId: "c2" }] } as unknown as Parameters<typeof SigningStatus>[0]["view"];
  const draw = (headline?: boolean) => html(<SigningStatus view={view} role="admin" timezone="Asia/Taipei" ownerSelf={false} headline={headline} />);
  assert.match(draw(), /<h3>/); assert.match(draw(), /重新送出/);
  assert.doesNotMatch(draw(true), /<h3>|重新送出/);
  assert.match(draw(false), /<h3>/, "the heading says something else: the card keeps its sentence");
});

test("whoever the lease list refuses reads 「租約」 above the lease, without a link", () => {
  for (const draw of [(noList?: boolean) => <LeaseHeaderV4 {...head({ noList })} />, (noList?: boolean) => <LeaseErrorV4 id="L" noList={noList} />, (noList?: boolean) => <LeaseLoadingV4 noList={noList} />]) {
    assert.match(html(draw()), /<a class="b4-back" href="\/m\/leases">/);
    assert.match(html(draw(true)), /<span class="b4-back">租約<\/span>/); assert.doesNotMatch(html(draw(true)), /href="\/m\/leases"/);
  }
});

test("cancelled, loading and failed", () => {
  const gone = html(<LeaseCancelledV4 lease={{ cancellation: { actor: "陳安禾", at: "2026-12-22 14:05", reason: "不再承租。" } } as Mgt180Lease} copy={{ reason: "原因", manual: "系統不會通知租客，請自行告知。", create: "建立新租約" }} create="/m/leases/new?roomId=r" />);
  assert.match(gone, /陳安禾・2026\/12\/22 14:05[\s\S]*不再承租。[\s\S]*請自行告知[\s\S]*href="\/m\/leases\/new\?roomId=r"/);
  assert.match(html(<LeaseLoadingV4 />), /aria-busy="true"/);
  assert.match(html(<LeaseErrorV4 id="L" />), /role="alert"[\s\S]*href="\/m\/leases\/L"/);
});

test("the page asks for the switch once, after the permission check; 3.0 stands behind it", () => {
  const source = readFileSync("src/components/v3/m/leases/mgt180-page.tsx", "utf8");
  assert.equal(source.match(/await pageBrandV4\(/g)?.length, 1);
  assert.ok(source.indexOf('redirect("/m/noperm?need=props.view")') < source.indexOf("await pageBrandV4("));
  assert.ok(source.indexOf("if (v4) return <LeaseFrameV4") < source.indexOf('return <section className="v3-lease"'));
});

test("the invitation in the signer's row: the actions of the full card; the row of 3.0 as before", () => {
  const props = { kind: "tenant", contactId: "c1", leaseId: "L", title: "租客邀請", name: "林家豪", requestId: "r", locale: "zh-TW",
    data: { state: "pending", inviteId: "i", sentAt: "2026/12/21 18:40", to: "jiahao@example.com", delivery: "sent", channel: "email", sendLive: true, resend: { sourceId: "i", used: false } } } as unknown as Parameters<typeof InviteCardV3>[0];
  const draw = (over: object) => html(<AppRouterContext.Provider value={{ refresh() {} } as never}><InviteCardV3 {...props} {...over} /></AppRouterContext.Provider>);
  const ids = (out: string) => [...out.matchAll(/data-testid="(v3-invite-(?:copy|qr|regenerate|resend|sent-at|sent-to|regen-line))"/g)].map(m => m[1]).sort();
  assert.deepEqual(ids(draw({ inline: true, whole: true })), ids(draw({})));
  assert.equal(ids(draw({})).length, 7);
  assert.deepEqual(ids(draw({ inline: true })), ["v3-invite-copy", "v3-invite-qr", "v3-invite-resend"]);
});
