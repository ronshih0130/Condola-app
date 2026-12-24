import * as mgt172 from "../../../i18n/lanes/brand-v3-mgt172";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as i18n from "../../../i18n";
import * as errors from "../../../i18n/errors";
import * as esignLane from "../../../i18n/lanes/brand-v3-esign";
import * as lane from "../../../i18n/lanes/brand-v3-invite-card";
import * as resendCopy from "../../../i18n/portal-resend";
import * as portalCopy from "../../../lib/portal-copy";
import * as portalPage from "../../../lib/portal-page";
import * as qr from "../../../lib/staff-invite-qr";
import { inviteSentAt, maskInviteEmail, maskInvitePhone } from "../../../lib/invite-mask";
import * as signingInviteTarget from "./leases/esign-invite-target";
import type { InviteCardData } from "../../../server/invite-card";

// B-005 S2a — R14-OWN-INVITE / R17-TEN-INVITE / R17-INVITE-NONE / R17-INVITE-RESENT / R17-REGEN (MGT-160-AC1…AC6).
const requireHere = createRequire(import.meta.url);
const source = (file: string) => readFileSync(file, "utf8");
function compile(text: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (name === "react" || name === "react/jsx-runtime") return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
const cardMocks = {
  "../../../i18n/lanes/brand-v3-mgt172":mgt172,
  "../../../server/mgt172-actions":{actionMgt172RetryMail:async()=>assert.fail("no retry during render")},
  "next/navigation": { usePathname: () => "/m/owners/c1", useRouter: () => ({ refresh() {} }) },
  "@/components/link": { __esModule: true, default: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => <a {...props}>{children}</a> },
  "../../../i18n/lanes/brand-v3-esign": esignLane, "../../../i18n": i18n, "../../../i18n/errors": errors, "../../../i18n/lanes/brand-v3-invite-card": lane,
  "../../../i18n/portal-resend": resendCopy, "../../../lib/portal-copy": portalCopy, "../../../lib/portal-page": portalPage,
  "../../../lib/staff-invite-qr": qr,
  "./leases/esign-invite-target": signingInviteTarget,
  "../../../server/auth-actions": { actionIssuePortalInvite: async () => assert.fail("no issue during render") },
  "../../../server/portal-resend-actions": { actionResendPortalInvite: async () => assert.fail("no resend during render") },
};
const card = compile(source("src/components/v3/m/invite-card.tsx"), cardMocks) as { InviteCardV3: (props: Record<string, unknown>) => React.ReactElement };
type Data = Exclude<InviteCardData, { state: "joined" }>;
// Spec-Change: MGT-160-AC11 — these approved texts (寄到, 再寄一次…) hold once an invitation can really be sent, so the
// fixture says so (`sendLive`). `notSent` is today: no sender.
const pending = (patch: Partial<Extract<Data, { state: "pending" }>> = {}): Data => ({
  state: "pending", inviteId: "i1", sentAt: "11/20 10:12", to: "c***@gmail.com", channel: "email", sendLive: true,
  resend: { sourceId: "i1", company: "安居物業", used: false }, ...patch,
});
const notSent = (patch: Partial<Extract<Data, { state: "pending" }>> = {}) => pending({ sendLive: undefined, ...patch });
function html(data: Data, kind: "owner" | "tenant" = "owner", partyRole: "primary" | "co_tenant" = "primary", name = "陳怡君") {
  const title = kind === "owner" ? "邀請" : lane.inviteCardCopy("zh-TW").tenantTitle.replace("{name}", name);
  return renderToStaticMarkup(<card.InviteCardV3 kind={kind} contactId="c1" leaseId={kind === "tenant" ? "l1" : undefined} title={title}
    name={name} partyRole={kind === "tenant" ? partyRole : undefined} data={data} requestId="r1" locale="zh-TW" />);
}
const text = (markup: string) => markup.replace(/<dialog[\s\S]*?<\/dialog>/g, "").replace(/<[^>]+>/g, " ");

test("MGT-160-AC1: owner pending card shows 邀請時間, masked 寄到, the four actions and the regenerate line", () => {
  const out = html(pending());
  const visible = text(out);
  for (const s of ["邀請", "邀請時間", "11/20 10:12", "寄到", "c***@gmail.com", "複製連結", "顯示 QR", "再寄一次 Email", "重新產生連結", "重新產生後，舊連結即失效。"]) {
    assert.ok(visible.includes(s), s);
  }
  assert.doesNotMatch(visible, /尚未邀請|此邀請已重寄過|再寄一次簡訊/);
  assert.match(out, /data-state="pending"/);
});

test("MGT-160-AC2 / AC7 / AC8: tenant card 「租客邀請・{名字}」 with 身分; a phone-only invitation offers 再寄一次簡訊", () => {
  const visible = text(html(pending({ to: "09**-***-112", channel: "phone" }), "tenant", "co_tenant", "林子豪"));
  for (const s of ["租客邀請・林子豪", "身分", "共同承租人", "09**-***-112", "再寄一次簡訊", "顯示 QR", "重新產生連結"]) assert.ok(visible.includes(s), s);
  const primary = text(html(pending(), "tenant", "primary", "陳怡君"));
  for (const s of ["租客邀請・陳怡君", "主要租客", "c***@gmail.com", "再寄一次 Email"]) assert.ok(primary.includes(s), s);
  assert.equal(text(html(pending())).includes("身分"), false, "the owner card has no 身分 row");
  assert.equal(visible.includes("再寄一次 Email"), false);
});

test("MGT-160-AC3: with no invitation the card shows the none line and only 複製連結", () => {
  const out = html({ state: "none" });
  const visible = text(out);
  assert.ok(visible.includes("尚未邀請。按「複製連結」即產生邀請連結。"));
  assert.ok(visible.includes("複製連結"));
  for (const s of ["邀請時間", "寄到", "顯示 QR", "再寄一次", "重新產生連結", "重新產生後"]) assert.equal(visible.includes(s), false, s);
  assert.equal(out.includes('data-testid="v3-invite-regen-dialog"'), true, "dialog element exists but is closed");
  assert.equal(out.includes(" open"), false);
});

test("an invitation that is over says so, not 「尚未邀請」, and offers the same button", () => {
  const over = text(html({ state: "none", lapsed: true }, "tenant", "primary", "陳怡君"));
  assert.ok(over.includes("陳怡君的邀請已失效。按「複製連結」即產生新的邀請連結。"));
  assert.ok(over.includes("複製連結"));
  for (const s of ["尚未邀請", "邀請時間", "顯示 QR", "重新產生後"]) assert.equal(over.includes(s), false, s);
  const shut = html({ state: "none", closed: true, lapsed: true }, "tenant", "primary", "陳怡君");
  for (const s of ["已失效", "複製連結", "<button"]) assert.equal(shut.includes(s), false, `no promise of a link: ${s}`);
});

test("MGT-160-AC4: after the one resend, the resent line replaces 再寄一次 (no regenerate line); flag OFF shows neither", () => {
  const used = text(html(pending({ resend: { sourceId: "i1", company: "安居物業", used: true } })));
  assert.ok(used.includes("此邀請已重寄過。如需再次寄送，請重新產生連結。"));
  for (const s of ["再寄一次", "重新產生後"]) assert.equal(used.includes(s), false, s);
  for (const s of ["複製連結", "顯示 QR", "重新產生連結"]) assert.ok(used.includes(s), s);
  const off = text(html(pending({ resend: null })));
  assert.equal(off.includes("再寄一次"), false);
  assert.equal(off.includes("此邀請已重寄過"), false);
  const noChannel = text(html(pending({ channel: null, to: "" })));
  assert.equal(noChannel.includes("再寄一次"), false);
  assert.equal(noChannel.includes("寄到"), false);
});

test("MGT-160-AC5: a 3.0 dialog confirms regenerate; no browser confirm; copy starts before the action", () => {
  const out = html(pending());
  const dialog = /<dialog[^>]*v3-invite-regen-dialog[\s\S]*?<\/dialog>/.exec(out)?.[0] ?? "";
  for (const s of ["重新產生連結？", "重新產生後，舊連結即失效。", "取消", "重新產生"]) assert.ok(dialog.includes(s), s);
  assert.match(dialog, /class="btn pri"[^>]*>重新產生</);
  const file = source("src/components/v3/m/invite-card.tsx");
  assert.equal(file.includes("window.confirm"), false);
  assert.ok(file.indexOf("startPortalCopy(link") < file.indexOf("await actionIssuePortalInvite"));
  assert.match(file, /portalPageTarget\(window\.location\.pathname\)/);
  assert.match(file, /sameId\(result\.contactId, contact\)/);
  assert.match(file, /<InviteResend key=\{resend\.sourceId\}/, "only the resend child is keyed by its invitation");
  assert.match(file, /readOnly value=\{url\}/, "clipboard fallback");
});

test("MGT-160-AC9: a pending invitation elsewhere shows only the line and 「前往該邀請」, no action", () => {
  const out = html({ state: "elsewhere", role: "owner", place: "信義路 2 樓", href: "/m/owners/c9" }, "tenant", "primary", "陳志豪");
  const visible = text(out);
  assert.ok(visible.includes("租客邀請・陳志豪"));
  assert.ok(visible.includes("陳志豪已有一份待接受的邀請（屋主・信義路 2 樓）。該邀請接受或失效後，即可在此邀請。"));
  assert.match(out, /<a[^>]*href="\/m\/owners\/c9"[^>]*>前往該邀請<\/a>/);
  for (const s of ["複製連結", "顯示 QR", "再寄一次", "重新產生連結", "邀請時間"]) assert.equal(out.includes(s), false, s);
  assert.equal(out.includes("<button"), false);
  assert.equal(out.includes("<dialog"), false);
  const owner = text(html({ state: "elsewhere", role: "tenant", place: "民生東路 3 樓", href: "/m/leases/l9" }, "owner", "primary", "陳志豪"));
  assert.ok(owner.includes("陳志豪已有一份待接受的邀請（租客・民生東路 3 樓）。"));
});

test("S2A-R01 / MGT-160-AC11: the link rejection is always observed; the copy notice does not use the address", () => {
  const file = source("src/components/v3/m/invite-card.tsx");
  assert.ok(file.indexOf("void link.catch(() => undefined);") < file.indexOf("const copyPromise = clipboard ?"));
  // Spec-Change: MGT-160-AC11 — the notice names the person and says to pass the link on; it never has the address.
  assert.doesNotMatch(file, /result\.email|i_portal_copied_for/);
  assert.match(file, /c\.copied\.replace\("\{name\}", \(\) => name\)/);
});

for (const kind of ["owner", "tenant"] as const) for (const channel of ["email", "phone"] as const)
  test(`MGT-160-AC11 ${kind} ${channel}: until sending is live the card says who it is for, and nothing says it was sent`, () => {
    const to = channel === "email" ? "c***@gmail.com" : "09**-***-112";
    for (const used of [false, true]) for (const delivery of [undefined, "link", "accepted", "paused"] as const) {
      const visible = text(html(notSent({ to, channel, delivery, resend: { sourceId: "i1", company: "安居物業", used } }), kind));
      for (const s of ["邀請對象", to, "邀請時間", "複製連結", "顯示 QR", "重新產生連結", "重新產生後，舊連結即失效。"]) assert.ok(visible.includes(s), `${s} ${delivery} ${used}`);
      assert.doesNotMatch(visible, /寄/, `${delivery} ${used}`);
    }
    const en = text(renderToStaticMarkup(<card.InviteCardV3 kind={kind} contactId="c1" leaseId="l1" title="Invitation" name="Synthetic" data={notSent({ to, channel })} requestId="r1" locale="en" />));
    assert.match(en, /\bFor\b/);
    assert.doesNotMatch(en, /sent|resend/i);
    assert.doesNotMatch(text(html(notSent({ to: "", channel: null }), kind)), /邀請對象/, "no contact, no row");
  });

test("MGT-160-AC6: owner page keeps OwnerForm below the card and puts the crumb in the page head", () => {
  const page = source("src/app/m/owners/[id]/page.tsx");
  const branch = page.slice(page.indexOf("if (cardData) {"), page.indexOf("const ready ="));
  assert.ok(branch.indexOf("v3-invite-head") < branch.indexOf("<InviteCardV3"));
  assert.ok(branch.indexOf("<InviteCardV3") < branch.indexOf("<OwnerForm"));
  assert.match(branch, /key=\{`owner:\$\{owner\.id\}`\}/, "card keyed by contact, not invitation");
  assert.equal(lane.inviteCardCopy("zh-TW").ownerCrumb.replace("{name}", "陳先生"), "物件與租客 › 屋主 › 陳先生");
  assert.equal(lane.inviteCardCopy("zh-TW").notJoined.replace("{name}", "陳先生"), "陳先生尚未加入租多啦。");
  assert.match(page, /PortalInviteButton/);
  const lease = source("src/app/m/leases/[id]/page.tsx");
  assert.match(lease, /id="tenant-invite"/);
  assert.match(lease, /key=\{`tenant:\$\{card\.contactId\}:\$\{id\}`\}/);
  assert.match(page, /card && card\.state !== "joined"/, "the owner page also renders the elsewhere card on 3.0");
});

test("MGT-160-AC1/AC2 masks and time: as drawn", () => {
  assert.equal(maskInviteEmail("chen@gmail.com"), "c***@gmail.com");
  assert.equal(maskInviteEmail("bad"), "");
  assert.equal(maskInvitePhone("+886912345678"), "09**-***-678");
  assert.equal(maskInvitePhone("+14155550123"), "•••123");
  assert.equal(maskInvitePhone(""), "");
  assert.equal(inviteSentAt(new Date("2026-11-20T02:12:00Z")), "11/20 10:12");
});

test("S2a zero outbound: no sender import or Twilio name in the S2a files", () => {
  for (const file of ["src/components/v3/m/invite-card.tsx", "src/server/invite-card.ts", "src/lib/invite-mask.ts", "src/i18n/lanes/brand-v3-invite-card.ts",
    "supabase/migrations/20261124090000_b005_s2_cotenant_invites.sql"]) {
    const text = source(file);
    assert.doesNotMatch(text, /server\/sms|from "\.\/mail"|twilio|notification-delivery|TWILIO_/i, file);
  }
});

test("invite-card.css: tokens only, 44px targets, scoped to the v3 brand", () => {
  const css = source("public/brand/v3/invite-card.css");
  assert.doesNotMatch(css.replace(/rgb\(0 0 0 \/ \.4\)/, ""), /#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i);
  assert.match(css, /min-height:44px/);
  for (const line of css.split("\n").filter(line => line.includes(" { ") && !line.startsWith("@media"))) {
    assert.ok(line.trim().startsWith('html[data-brand="v2"][data-brand-v3] '), line);
  }
});

test("MGT-158-AC17 inline controls do not duplicate the tenant card or its dialog IDs", () => {
  const out = renderToStaticMarkup(<card.InviteCardV3 inline kind="tenant" contactId="c1" leaseId="l1"
    title={lane.inviteCardCopy("zh-TW").tenantTitle.replace("{name}", "陳怡君")} name="陳怡君" data={pending()} requestId="r1" locale="zh-TW" />);
  const visible = text(out);
  for (const label of ["複製連結", "顯示 QR", "再寄一次"]) assert.ok(visible.includes(label));
  assert.doesNotMatch(out, /data-testid="v3-invite-card"|<h2>租客邀請|邀請時間|寄到|v3-invite-regenerate/);
  assert.match(out, /id="v3-invite-regen-signing-c1"/);
  assert.doesNotMatch(visible, /再寄一次 Email|重新產生連結/);
});

for (const locale of ["zh-TW", "en"] as const) for (const copied of [true, false]) test(`UX 12/07 MGT-160 ${locale}: server-issued link changes status while refresh is stale, clipboard ${copied ? "succeeds" : "fails"}`, async () => {
  const descriptors = ["window", "navigator"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  try {
    {
      let index = 0, refreshes = 0;
      const states: unknown[] = [];
      const refs: unknown[] = [];
      let refIndex = 0;
      Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { pathname: "/m/leases/l1" } } });
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async () => { if (!copied) throw Error("clipboard refused"); } } } });
      const { InviteCardV3 } = compile(source("src/components/v3/m/invite-card.tsx"), {
        ...cardMocks,
        react: { ...React, useEffect: () => {}, useState: (initial: unknown) => {
          const i = index++;
          if (!(i in states)) states[i] = initial;
          return [states[i], (value: unknown) => { states[i] = value; }];
        }, useRef: (initial: unknown) => {
          const i = refIndex++;
          return refs[i] ?? (refs[i] = { current: initial });
        } },
        "next/navigation": { usePathname: () => "/m/leases/l1", useRouter: () => ({ refresh: () => { refreshes++; } }) },
        "../../../server/auth-actions": { actionIssuePortalInvite: async () => ({ ok: true, activated: false, contactId: "c1", url: "https://example.test/invite", name: "Synthetic", email: "fixture@example.invalid" }) },
      }) as typeof card;
      function render() {
        index = refIndex = 0;
        const el = InviteCardV3({ kind: "tenant", contactId: "c1", leaseId: "l1", title: "邀請", name: "Synthetic", data: { state: "none" }, requestId: "r", locale });
        return (el.type as (p: unknown) => React.ReactElement)(el.props);
      }
      function find(el: unknown): React.ReactElement<{ onClick: () => void }> | undefined {
        if (!React.isValidElement<{ children?: React.ReactNode; "data-testid"?: string; onClick: () => void }>(el)) return;
        if (el.props["data-testid"] === "v3-invite-copy") return el;
        for (const child of React.Children.toArray(el.props.children)) {
          const found = find(child); if (found) return found;
        }
      }
      const initial = render();
      if (locale === "zh-TW") assert.match(renderToStaticMarkup(initial), /尚未邀請/);
      else assert.ok(renderToStaticMarkup(initial).includes(lane.inviteCardCopy(locale).none));
      const button = find(initial); assert.ok(button); button.props.onClick();
      await new Promise(resolve => setImmediate(resolve));
      const out = renderToStaticMarkup(render());
      if (locale === "zh-TW") {
        assert.doesNotMatch(out, /尚未邀請/);
        assert.match(out, /已邀請/);
      } else {
        assert.ok(!out.includes(lane.inviteCardCopy(locale).none));
        assert.ok(out.includes(i18n.makeT(locale)("i_status_invited")));
      }
      assert.doesNotMatch(out, /fixture@example\.invalid/);
      if (copied) assert.ok(out.includes(locale === "zh-TW" ? "已複製Synthetic的邀請連結，請自行傳給對方。" : "Copied Synthetic&#x27;s invitation link. Please send it to them yourself."));
      assert.equal(out.includes('data-testid="v3-invite-copied"'), copied);
      assert.equal(out.includes('data-testid="v3-invite-fallback"'), !copied);
      assert.equal(refreshes, 1);
    }
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

// Spec-Change: MGT-172 — definite create-delivery rejection uses retry, not the one-resend control.
test("MGT-172 AC10 rejected card has independent retry and failure copy",()=>{
  const failure=html(pending({delivery:"rejected"}),"tenant");
  assert.match(failure,/寄送失敗，請確認 Email 後再寄一次。/);
  assert.match(failure,/data-testid="mgt172-mail-retry"/);
  assert.doesNotMatch(failure,/data-testid="v3-invite-resend-button"/);
  const accepted=html(pending({delivery:"accepted"}),"tenant");
  assert.match(accepted,/data-testid="v3-invite-resend-button"/);
  assert.doesNotMatch(accepted,/mgt172-mail-retry/);
});

test("MGT-172 repeated retry failure leaves only the existing parent alert",async()=>{
  for(const reject of [true,false]){
    const states:unknown[]=[];
    const refs:{current:unknown}[]=[];
    let index=0,refIndex=0,refreshes=0;
    const mocks={
      ...cardMocks,
      react:{
        ...React,
        useState:(initial:unknown)=>{
          const slot=index++;
          if(!(slot in states)) states[slot]=initial;
          return [states[slot],(next:unknown)=>{states[slot]=next;}];
        },
        useRef:(initial:unknown)=>refs[refIndex++]??(refs[refIndex-1]={current:initial}),
      },
      "../../../server/mgt172-actions":{actionMgt172RetryMail:async()=>{
        if(reject)throw new Error("local test");
        return {state:"rejected"};
      }},
    };
    const {CreateSigningRetry}=compile(source("src/components/v3/m/invite-card.tsx")+"\nexport { CreateSigningRetry };",mocks) as {
      CreateSigningRetry:(props:{invitationId:string;locale:string;onDone:()=>void})=>React.ReactElement<{children:React.ReactNode}>;
    };
    const render=()=>{
      index=refIndex=0;
      return CreateSigningRetry({invitationId:"fixture",locale:"zh-TW",onDone:()=>{refreshes++;}});
    };
    const button=React.Children.toArray(render().props.children).find(React.isValidElement) as React.ReactElement<{onClick:()=>Promise<void>}>;
    await button.props.onClick();
    const childMarkup=renderToStaticMarkup(render());
    assert.doesNotMatch(childMarkup,/role="alert"/);
    assert.equal(refreshes,reject?0:1);
    assert.equal((html(pending({delivery:"rejected"}),"tenant").match(/寄送失敗，請確認 Email 後再寄一次。/g)??[]).length,1);
  }
});

test("MGT-191-AC1: where a tenant can't be invited again, their lease says first that they have not joined", () => {
  const closed: Data = { state: "none", closed: true };
  const onLease = html(closed, "tenant");
  assert.match(text(onLease), /陳怡君尚未加入租多啦。\s+前一次加入留下了訊息、報修、證件或繳款資料等，目前無法重新邀請。/);
  assert.doesNotMatch(onLease, /<button/);
  assert.doesNotMatch(html(closed, "owner"), /尚未加入租多啦/, "the owner's page says it in its own heading");
  const tenantPage = renderToStaticMarkup(<card.InviteCardV3 tenantPage kind="tenant" contactId="c1" leaseId="l1" title="邀請" name="陳怡君" data={closed} requestId="r1" locale="zh-TW" />);
  assert.doesNotMatch(tenantPage, /尚未加入租多啦/);
  const english = renderToStaticMarkup(<card.InviteCardV3 kind="tenant" contactId="c1" leaseId="l1" title="Invite" name="陳怡君" data={closed} requestId="r1" locale="en" />).replaceAll("&#x27;", "'");
  assert.match(text(english), /陳怡君 has not joined Condola yet\.\s+The earlier join left messages, .* so this person can't be invited again for now\./);
});
