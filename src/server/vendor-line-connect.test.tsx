import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { continueInLine } from "../app/v/[token]/continue-in-line";
import { VendorLineMessageLines } from "../components/v3/m/vendor-line-message";
import { CancelVendorLine } from "../components/v3/m/vendors/cancel-line";
import { VendorPageV3 } from "../components/v3/m/vendors/vendor-page";
import { VendorLineDone, VendorLineSection } from "../components/v3/vendor/line-connect";
import { vendorShellNavigation } from "../components/v3/vendor/workbench-shell";
import { makeT } from "../i18n";
import { vendorLineReturn } from "../lib/vendor-line-return";
import type { VendorJobLine } from "./line/vendor-connect";
import type { VendorPage } from "./line/vendor-staff";
import type { VendorDispatchView } from "./vendor-repair";

// VEN-33: what each side reads. The database tests are in vendor-line-connect.integration.test.ts.
const company = "安居物業", token = "t".repeat(43), html = (node: React.ReactNode) => renderToStaticMarkup(<>{node}</>);
const connected = (patch: Partial<Extract<VendorJobLine, { state: "connected" }>> = {}): VendorJobLine =>
  ({ state: "connected", signedIn: true, receives: true, friend: "yes", friendId: "@local", ...patch });
const section = (line: VendorJobLine, patch: Partial<React.ComponentProps<typeof VendorLineSection>> = {}) =>
  html(<VendorLineSection locale="zh-TW" token={token} company={company} line={line} offer accepted returned={null} failed="打不開 LINE" {...patch} />);

test("AC1: after 「接下工單」 one sentence and an outline button; before that, or with nothing to offer, nothing", () => {
  const offer = section({ state: "offer" });
  assert.match(offer, /<p>日後安居物業派工，或到場時間確認時，可以用 LINE 通知你。<\/p>/);
  assert.match(offer, /<button type="button" class="v-token-secondary"[^>]*>用 LINE 接收通知<\/button>/);
  assert.doesNotMatch(offer, /v-token-primary/);
  assert.equal(section({ state: "offer" }, { accepted: false }), "", "not accepted yet");
  assert.equal(section({ state: "offer" }, { offer: false }), "", "no visit to LINE can start from this link");
  assert.equal(section({ state: "none" }), "");
});

test("AC3: messages are promised only to somebody who can get them", () => {
  const done = (line: VendorJobLine, returned: "connected" | null = "connected") => html(<VendorLineDone locale="zh-TW" line={line} returned={returned} />);
  assert.match(done(connected()), /已連結 LINE，日後的派工會用 LINE 通知你。/);
  for (const line of [connected({ friend: "no" }), connected({ friend: "unknown" }), connected({ receives: false }), { state: "none" } as const]) assert.equal(done(line), "");
  assert.equal(done(connected(), null), "", "said once, not on every visit");

  const no = section(connected({ friend: "no" }));
  assert.match(no, /已連結 LINE，但尚未加入好友，因此收不到通知。/);
  assert.match(no, /<a class="v-token-secondary" href="https:\/\/line\.me\/R\/ti\/p\/%40local">加入好友<\/a>/);
  const unknown = section(connected({ friend: "unknown" }));
  assert.doesNotMatch(unknown, /尚未加入好友/, "not known isn't no");
  assert.match(unknown, />加入好友</);
  assert.doesNotMatch(section(connected()), /加入好友/);
  assert.doesNotMatch(section(connected({ friend: "no", friendId: "javascript:x" })), /line\.me|javascript/);
});

test("AC4: 「通知設定」 is a link for the vendor who is signed in, and a visit to LINE for everybody else", () => {
  assert.match(section(connected()), /<a class="v-token-text" href="\/vendor-account\/notifications">通知設定<\/a>/);
  assert.match(section(connected({ signedIn: false })), /<button type="button" class="v-token-text"[^>]*>通知設定<\/button>/);
  assert.match(section(connected(), { accepted: false }), /通知設定/, "a connected vendor finds it on a new job as well");
  assert.deepEqual(vendorShellNavigation("zh-TW", true, false), { areas: [{ id: "notifications", href: "/vendor-account/notifications", label: "通知", icon: "bell" }], more: [] });
  assert.deepEqual(vendorShellNavigation("zh-TW", true).areas.map(area => area.id), ["home", "jobs", "payments", "notifications"], "with the workbench as before");
});

test("AC6 and AC7: a refusal names nobody, and a vendor connected by somebody else gets no offer", () => {
  const refused = section({ state: "offer" }, { returned: "refused" });
  assert.match(refused, /<p role="status">目前無法連結此 LINE 帳號。派工仍會以連結傳給你。<\/p>/);
  assert.doesNotMatch(refused, /安居物業|用 LINE 接收通知/);
  const taken = section({ state: "taken" });
  assert.match(taken, /此廠商已連結 LINE。如未收到通知，請聯絡安居物業。/);
  assert.doesNotMatch(taken, /用 LINE 接收通知|加入好友/);
  assert.match(section({ state: "offer" }, { returned: "error" }), /<p role="alert">打不開 LINE<\/p>.*用 LINE 接收通知/, "an error can be tried again");
  for (const value of ["yes", "", undefined, ["connected"]]) assert.equal(vendorLineReturn(value), null);
});

test("AC5: the three sentences for the company, and 「請向廠商確認」 only with the first one that arrived", () => {
  const says = (message: "sent" | "sentFirst" | "refused" | "unknown") => html(<VendorLineMessageLines locale="zh-TW" message={message} vendor="$&水電" />);
  assert.match(says("sent"), /<p>已用 LINE 通知\$&amp;水電。<\/p>/);
  assert.doesNotMatch(says("sent"), /請向廠商確認/);
  assert.match(says("sentFirst"), /<p>請向廠商確認是本人連結。<\/p>/);
  assert.match(says("refused"), /LINE 通知未送出，請將連結傳給/);
  assert.match(says("unknown"), /無法確認 LINE 通知是否送出，請將連結傳給/);
});

test("AC5: on the repair, 「分享連結」 is there in every case, and solid only when staff have to send the link", async () => {
  // The real component, compiled the way the app does it, with the server's actions left out. As in reminder-suppression.test.tsx.
  const { createRequire } = await import("node:module"), { resolve } = await import("node:path"), { default: ts } = await import("typescript");
  const load = (relative: string): Record<string, unknown> => {
    const file = resolve(relative), require = createRequire(file), exports: Record<string, unknown> = {};
    const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    new Function("require", "exports", code)((name: string) => name === "@/server/actions" || name === "@/server/vendor-link-actions" ? new Proxy({}, { get: () => () => undefined })
      : name === "./vendor-link-field" ? load("src/components/vendor-link-field.tsx") : require(name), exports);
    return exports;
  };
  const VendorDispatch = load("src/components/vendor-dispatch.tsx").VendorDispatch as typeof import("../components/vendor-dispatch").VendorDispatch;
  const job = { jobId: "job", vendorName: "大明水電", phone: "0912-000-000", window: "平日白天", expiresAt: "2026-12-30", link: "https://app.example/v/token", linkOpen: true,
    reported: false, reportedCost: null, cost: "done" as const, savedPayer: "owner", savedCost: null, confirmed: false, revoked: false, expenseId: null };
  const view = (patch: Partial<VendorDispatchView>) => html(<VendorDispatch ticketId="ticket" canDispatch canConfirm={false}
    job={{ ...job, ...patch }} vendors={[]} currency="TWD" selectedVendorId="" t={makeT("zh-TW")} locale="zh-TW" calendar="gregorian" />);
  const recordOnly = /Condola 只記錄指派資訊/, sendYourself = /請自行把連結傳給師傅/, share = (view: string) => /<button[^>]*data-testid="vendor-share"[^>]*>([^<]*)/.exec(view);
  for (const lineMessage of ["sent", "sentFirst"] as const) {
    const shown = view({ lineMessage });
    assert.match(shown, /已用 LINE 通知大明水電。/);
    assert.doesNotMatch(shown, recordOnly);
    assert.doesNotMatch(shown, sendYourself);
    assert.equal(share(shown)?.[1], "分享連結");
    assert.match(share(shown)![0], /class="btn"/);
  }
  for (const lineMessage of ["refused", "unknown"] as const) {
    const shown = view({ lineMessage });
    assert.match(shown, recordOnly);
    assert.match(shown, sendYourself);
    assert.doesNotMatch(shown, /已用 LINE 通知/);
    assert.match(share(shown)![0], /class="btn pri"/);
  }
  const before = view({});
  assert.match(before, recordOnly);
  assert.match(before, sendYourself);
  assert.doesNotMatch(before, /vendor-share|vendor-line-message|vendor-page/, "a vendor without LINE: as before");
  assert.doesNotMatch(view({ lineMessage: "sent", linkOpen: false, revoked: true }), /vendor-share|vendor-line-message/, "nothing to share once the link is off");
  assert.match(view({ vendorHref: "/m/vendors/contact?ticket=ticket" }), /<a href="\/m\/vendors\/contact\?ticket=ticket"[^>]*>大明水電<\/a>/);
});

const page = (patch: Partial<VendorPage> = {}): VendorPage => ({ name: "大明水電", phone: "0912-000-000", line: { connectedOn: "2026/12/23", cancel: null }, repairs: [], ...patch });
test("AC7: the vendor's page has the name, the phone, since when LINE is connected, and the way back", () => {
  const view = (value: VendorPage, ticketId: string | null = null) => html(<VendorPageV3 locale="zh-TW" contactId="contact" page={value} ticketId={ticketId} />);
  const plain = view(page());
  assert.match(plain, /<h1>大明水電<\/h1>/);
  assert.match(plain, /<dt>LINE<\/dt><dd>已連結・2026\/12\/23<\/dd>/);
  assert.match(plain, /請向廠商確認是本人連結。/);
  assert.match(plain, /href="\/m\/tickets"[^>]*>‹ 維修/);
  assert.doesNotMatch(plain, /取消 LINE 連結/, "only an administrator gets the button");
  assert.match(view(page(), "ticket-1"), /href="\/m\/tickets\/ticket-1"[^>]*>‹ 維修/);
  assert.match(view(page({ line: { connectedOn: "2026/12/23", cancel: "link" } })), /取消大明水電的 LINE 連結？/);
  const after = view(page({ line: null, repairs: [{ id: "ticket-2", number: "12", title: "漏水", status: "in_progress" }] }));
  assert.doesNotMatch(after, /已連結|取消 LINE 連結/);
  assert.match(after, /<a href="\/m\/tickets\/ticket-2">#12 漏水<\/a>/);
});

test("AC7: the confirmation says what ends and what doesn't, and nothing is cancelled by opening it", () => {
  let asked = 0;
  const view = html(<CancelVendorLine locale="zh-TW" contactId="contact" linkId="link" name="大明水電" action={async () => { asked++; return "saved"; }} />);
  assert.match(view, /日後的派工不會再傳到對方的 LINE。已經傳出的工單連結仍可使用，如需停止，請到該筆報修按「停用連結」。/);
  assert.equal(asked, 0);
});

test("AC2: the visit to LINE says what it is for", async () => {
  for (const purpose of ["connect", "settings"] as const) {
    const sent: Record<string, string>[] = [], opened: string[] = [];
    assert.equal(await continueInLine(token, { navigate: path => { opened.push(path); }, fetch: async (_url, init) => {
      sent.push(JSON.parse(String(init!.body)) as Record<string, string>);
      return Response.json(sent.length === 1 ? { csrf: "c" } : { liffUrl: `/v/liff?flow=${"f".repeat(43)}` });
    } }, purpose), true);
    assert.equal(sent[1].vendorMatch, purpose); assert.equal(opened.length, 1);
  }
});

/** public/vendor-line-connect.js with a stand-in page. */
function agreePage(answer: () => Response) {
  const box = () => ({ checked: false }), button = { disabled: false }, error = { hidden: true };
  const form: { onsubmit?: (event: { preventDefault(): void }) => Promise<void>; querySelector: () => typeof button } = { querySelector: () => button };
  const nodes: Record<string, unknown> = { "connect-data": { textContent: JSON.stringify({ csrf: "c", flow: "f", termsVersion: "t1", privacyVersion: "p1" }) },
    "connect-form": form, "connect-error": error, "connect-terms": box(), "connect-line": box() };
  const sent: Record<string, string>[] = [], went: string[] = [];
  runInNewContext(readFileSync("public/vendor-line-connect.js", "utf8"), { document: { getElementById: (id: string) => nodes[id] }, JSON, Error,
    location: { replace: (to: string) => { went.push(to); }, reload: () => { went.push("reload"); } },
    fetch: async (_url: string, init: { body: string }) => { sent.push(JSON.parse(init.body) as Record<string, string>); return answer(); } });
  return { sent, went, button, error, tick: (id: string) => { (nodes[id] as { checked: boolean }).checked = true; }, press: () => form.onsubmit!({ preventDefault() {} }) };
}
test("AC2: nothing leaves the page before both boxes are ticked; the versions on the page are the ones sent", async () => {
  const p = agreePage(() => Response.json({ next: `/v/${token}?line=connected` }));
  await p.press(); p.tick("connect-terms"); await p.press();
  assert.deepEqual(p.sent, []);
  p.tick("connect-line"); await p.press();
  assert.deepEqual(p.sent, [{ csrf: "c", flow: "f", terms: "true", line: "true", termsVersion: "t1", privacyVersion: "p1" }]);
  assert.deepEqual(p.went, [`/v/${token}?line=connected`]);
});
test("AC2: other terms meanwhile show the page again; an error or a foreign address stays here and can be tried again", async () => {
  for (const [answer, went, alert] of [
    [() => new Response("{}", { status: 409 }), ["reload"], false],
    [() => new Response("{}", { status: 503 }), [], true],
    [() => Response.json({ next: "https://example.invalid/" }), [], true],
    [() => Response.json({ next: `/v/${token}?line=connected&x=1` }), [], true],
  ] as const) {
    const p = agreePage(answer); p.tick("connect-terms"); p.tick("connect-line"); await p.press();
    assert.deepEqual(p.went, went); assert.equal(p.error.hidden, !alert); assert.equal(p.button.disabled, !alert);
  }
});
