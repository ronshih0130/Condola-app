// Spec-Change: PLT-59 PR 3 — both explicit checkboxes required.
import assert from "node:assert/strict";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { deliverJoinCode, emailCodeCopy, joinCodeHash, joinCodeMatches, joinCodeMessage, maskedJoinEmail } from "./invite-email-code";
import { SERVICE_EMAIL, type MailResult } from "../mail";
import { makeT } from "../../i18n";
import { joinEmailCopy } from "../../i18n/lanes/join-email-code";
import { lineTenantCopy } from "../../i18n/line-tenant";
import { inviteJoinPanel } from "./invite-join-panel";

test("PLT-59 AC4/AC6 hash is domain bound to issuance, invitation, flow, user, subject and email", () => {
 const old = process.env.ESIGN_EMAIL_SECRET;
 process.env.ESIGN_EMAIL_SECRET = randomBytes(32).toString("hex");
 try {
  const binding = { id: randomUUID(), flow_id: randomUUID(), user_id: randomUUID(), subject_hash: randomBytes(32).toString("hex"),
   invitation_id: randomUUID(), org_id: randomUUID(), email_hash: randomBytes(32).toString("hex") };
  const code = String(randomInt(100000,1000000)), hash = joinCodeHash(binding,code);
  assert.ok(/^[a-f0-9]{64}$/.test(hash)); assert.ok(joinCodeMatches(binding,code,hash));
  for (const key of Object.keys(binding)) assert.equal(joinCodeMatches({ ...binding, [key]: randomUUID() },code,hash),false,key);
  assert.equal(joinCodeMatches(binding,"invalid",hash),false);
  assert.equal(joinCodeMatches(binding,code,""),false);
  delete process.env.ESIGN_EMAIL_SECRET;
  assert.throws(() => joinCodeHash(binding,code),/line_unavailable/);
 } finally { if (old === undefined) delete process.env.ESIGN_EMAIL_SECRET; else process.env.ESIGN_EMAIL_SECRET = old; }
});
test("PLT-59 AC6 approved string 21 and delivery outcomes in every environment", async () => {
 const code = String(randomInt(100000,1000000));
 const message = joinCodeMessage("owner@example.test",code,"安居物業");
 assert.equal(message.subject,"你的租多啦驗證碼");
 assert.ok(message.text === `你的驗證碼是 ${code}，10 分鐘內有效。有人正在用 LINE 加入安居物業，並連到你的租多啦帳號。如果不是你本人，請忽略這封信，你的帳號不會有任何變更。`);
 assert.equal(message.html, `<p>${message.text}</p>`);
 const escaped = joinCodeMessage("owner@example.test", code, "<script>&");
 assert.ok(escaped.html.includes(`你的驗證碼是 ${code}，10 分鐘內有效。`));
 assert.ok(escaped.html.includes("加入&lt;script&gt;&amp;，"));
 assert.ok(!escaped.html.includes("<script>"));
 assert.equal(message.replyTo, SERVICE_EMAIL);
 const old = process.env.CONDOLA_ENV;
 try {
  for (const env of ["staging", "staging-real", "production", undefined]) {
   if (env === undefined) delete process.env.CONDOLA_ENV; else process.env.CONDOLA_ENV = env;
   for (const outcome of ["ok", "not-ok", "throw"]) {
    let sends = 0, sameMessage = false;
    const sender = async (sent: typeof message): Promise<MailResult> => {
     sends++;
     sameMessage = sent === message;
     if (outcome === "throw") throw new Error("fake sender failure");
     return outcome === "ok" ? { ok: true, messageId: "fake", provider: "cloudflare" }
      : { ok: false, skipped: true, reason: "send failed" };
    };
    assert.equal(await deliverJoinCode(message, sender), outcome === "ok" ? "accepted" : "failed");
    assert.equal(sends, 1);
    assert.ok(sameMessage);
   }
  }
 } finally { if (old === undefined) delete process.env.CONDOLA_ENV; else process.env.CONDOLA_ENV = old; }
 assert.equal(maskedJoinEmail("ron@example.test"),"r•••n@example.test");
});
test("PLT-59 AC1-AC5 approved card states omit password, escape text and require unticked consent", () => {
 const base = { verified: true, lineJoin: true as const, company: "安居物業", joinIdentity: "信義路 2 樓" };
 for (const state of ["send","code","code_wrong","code_expired","code_locked","send_locked"] as const) {
  for (const requiresTotp of [false,true]) {
   const html = inviteJoinPanel({ ...base, emailCode: { state, maskedEmail: "r•••n@example.test", requiresTotp,resendAt: 0 } },"zh-TW")!;
   assert.doesNotMatch(html,/name="password"|type="password"/);
   assert.match(html,/身分/);
   if (state === "send") {
    assert.ok(html.includes(emailCodeCopy.sendTitle)); assert.ok(html.includes(emailCodeCopy.notMine));
    assert.ok(html.includes("請聯絡安居物業更正邀請的 Email。")); assert.doesNotMatch(html,/name="emailCode"/);
   } else if (state === "code_locked" || state === "send_locked") {
    assert.doesNotMatch(html,/name="emailCode"|name="consent"/);
    assert.ok(html.includes(emailCodeCopy[state]));
    if (state === "send_locked") assert.match(html,/<button[^>]*disabled/);
   } else {
    assert.match(html,/name="emailCode"/); assert.equal(html.includes('name="secondFactor"'),requiresTotp);
    assert.match(html,/<button[^>]*id="line-submit"[^>]*disabled/);
    assert.doesNotMatch(html.match(/<input[^>]*name="consent"[^>]*>/)![0],/checked/);
    if (state !== "code") assert.ok(html.includes(emailCodeCopy[state]));
   }
  }
 }
 const expired = inviteJoinPanel({ ...base,verified:false,joinExpired:true },"zh-TW")!;
 assert.ok(expired.includes(emailCodeCopy.expiredTitle)); assert.ok(expired.includes("尚未加入安居物業。"));
 assert.match(expired,/plt59-restart/); assert.doesNotMatch(expired,/name="emailCode"|password/);
 const escaped = inviteJoinPanel({ ...base,company:"<script>",joinExpired:true },"zh-TW")!;
 assert.doesNotMatch(escaped,/<script>/);
});
const script = readFileSync("public/line-bootstrap.js","utf8");
function browser(state = "code", requiresTotp = false, error: { error: string; company?: string; linked?: true } = { error: "code_wrong" }) {
 let now = 1000; const calls: Record<string,string>[] = []; let tick = () => {};
 const emailCode = { value:"", oninput:()=>{} }, consent = { checked:false,onchange:()=>{} }, secondFactor = { value:"",oninput:()=>{} };
 const portalConsent = { checked:false,onchange:()=>{} };
 const form = { elements:{emailCode,consent,portalConsent,...(requiresTotp?{secondFactor}:{})},onsubmit:undefined as unknown as (e:{preventDefault():void})=>Promise<void> };
 const submit = { disabled:true }, send = {disabled:true,textContent:"",onclick:undefined as unknown as ()=>Promise<void>};
 const nodes: Record<string,{ hidden?: boolean; disabled?: boolean; textContent?: string; outerHTML?: string; onclick?: () => void } | typeof form | null> = {"line-confirm":state === "code"?form:null,"line-submit":state === "code"?submit:null,"plt59-send":send,
  "plt59-not-mine":{},"plt59-send-actions":{hidden:false},"plt59-correct-email":{hidden:true},"line-status":{hidden:true},"plt59-code-error":{hidden:true},"plt59-join-panel":{outerHTML:""}};
 const status = { hidden: true, textContent: lineTenantCopy("zh-TW").unavailable, dataset: lineTenantCopy("zh-TW") };
 nodes["line-status"] = status;
 const config = {lineJoin:true,verified:true,flow:"opaque",csrf:"proof",emailCode:{state,requiresTotp,resendAt:61000}};
 runInNewContext(script+'\nrunInviteEmailCode(config);',{config,document:{getElementById:(id:string)=>nodes[id]},window:{},
  Date:{now:()=>now},setInterval:(fn:()=>void)=>{tick=fn;return 1;},clearInterval:()=>{},location:{assign:()=>{}},
  fetch:async (_:string,opts:{body?:string})=>{calls.push(JSON.parse(opts.body??"{}"));return {ok:false,json:async()=>error};}});
 return { status,nodes,form,submit,send,emailCode,consent,portalConsent,secondFactor,calls,advance:(ms:number)=>{now+=ms;tick();} };
}
test("PLT-59 AC1/AC2 browser never auto-sends; not-my-email sends nothing; countdown uses elapsed time", async () => {
 const b=browser("send"); assert.equal(b.calls.length,0);assert.equal(b.send.disabled,true);
 assert.equal(b.send.textContent,"重新寄送（60 秒後）");
 b.advance(59001);assert.equal(b.send.disabled,true);assert.equal(b.send.textContent,"重新寄送（1 秒後）");
 b.advance(1000);assert.equal(b.send.disabled,false);
 (b.nodes["plt59-not-mine"] as {onclick:()=>void}).onclick();assert.equal((b.nodes["plt59-send-actions"] as {hidden:boolean}).hidden,true);
 assert.equal((b.nodes["plt59-correct-email"] as {hidden:boolean}).hidden,false);assert.equal(b.calls.length,0);
});
test("PLT-59 AC2/AC3 browser requires consent and both complete codes; wrong code stays on card", async () => {
 const b=browser("code",true), event={preventDefault(){}};
 await b.form.onsubmit(event);assert.equal(b.calls.length,0);
 b.emailCode.value=String(randomInt(100000,1000000));b.emailCode.oninput();assert.equal(b.submit.disabled,true);
 b.consent.checked=true;b.consent.onchange();assert.equal(b.submit.disabled,true);
 b.secondFactor.value=String(randomInt(100000,1000000));b.secondFactor.oninput();assert.equal(b.submit.disabled,true);
 b.portalConsent.checked=true;b.portalConsent.onchange();assert.equal(b.submit.disabled,false);
 b.consent.checked=false;b.consent.onchange();assert.equal(b.submit.disabled,true);
 b.consent.checked=true;b.consent.onchange();await b.form.onsubmit(event);
 assert.equal(b.calls.length,1);assert.equal(b.calls[0].consentTextKey,"line.binding.v1");assert.equal(b.calls[0].portalConsent,"true");
 assert.equal((b.nodes["plt59-code-error"] as {textContent:string}).textContent,emailCodeCopy.code_wrong);
});
test("PLT-59 storage is private hash-only, registered and creates no definer or RPC", () => {
 const migration="20261214090000_plt59_email_code.sql", sql=readFileSync(`supabase/migrations/${migration}`,"utf8");
 assert.match(sql,/ENABLE ROW LEVEL SECURITY/);assert.match(sql,/REVOKE ALL.*PUBLIC,anon,authenticated/);
 assert.match(sql,/GRANT SELECT,INSERT,UPDATE,DELETE.*service_role/);
 assert.doesNotMatch(sql,/CREATE (?:OR REPLACE )?FUNCTION|SECURITY DEFINER|\bcode\s+text|\bemail\s+text/i);
 assert.match(sql,/CHECK \(delivery IN \('pending','accepted','failed'\)\)/);
 assert.match(sql,/code_hash text NOT NULL/);assert.match(sql,/user_id,sent_at DESC/);
 assert.ok(readFileSync("scripts/write-pr-migrations.mjs","utf8").includes(migration));
 assert.ok(readFileSync("src/server/lease-rules.test.ts","utf8").includes(migration));
});

test("PLT-59 before LINE verification: no password, email destination or factor fields", () => {
 const html=inviteJoinPanel({lineJoin:true,verified:false,company:"公司"},"zh-TW")!;
 assert.doesNotMatch(html,/password|name="emailCode"|secondFactor|maskedEmail|寄送驗證碼/);
});

test("PLT-59 AC5 recovery cookie preserves expired-page proof without changing ordinary browserProof", async () => {
 const { browserProof, LINE_JOIN_RECOVERY_COOKIE } = await import("./login-routes");
 const browser=randomBytes(32).toString("base64url"),csrf=randomBytes(32).toString("base64url");
 const request=new Request("https://local.test/t/liff",{headers:{cookie:`${LINE_JOIN_RECOVERY_COOKIE}=${browser}.${csrf}`}});
 assert.throws(()=>browserProof(request),/csrf/);
 const proof=browserProof(request,true);assert.ok(proof.browser===browser && proof.csrf===csrf);
 assert.throws(()=>browserProof(new Request("https://local.test/t/liff"),true),/csrf/);
});

test("PLT-59 OFF or failed flag lookup reaches no account, code table, audit or write", async () => {
 const { emailJoinContextOn } = await import("./invite-email-code"), { lineHash } = await import("./login-token");
 const old=process.env.LINE_PLATFORM_ENABLED;process.env.LINE_PLATFORM_ENABLED="true";
 try {
  for (const failed of [false,true]) {
   const proof={browser:randomBytes(32).toString("base64url"),csrf:randomBytes(32).toString("base64url")};
   const calls:string[]=[];
   const db={query:async(sql:string)=>{
    calls.push(sql);
    if(/^SELECT .* FROM app\.b033_line_flows/.test(sql))return {rows:[{kind:"invite",persona:"tenant",org_id:"org",line_channel_id:"channel",browser_hash:lineHash(proof.browser),csrf_hash:lineHash(proof.csrf),expires_at:new Date(Date.now()+60000),attempts:0}]};
    if(sql.includes("FROM line_channels ch"))return {rows:[{id:"channel",tenant_config_verified_at:new Date(),login_channel_id:"local",login_channel_secret_ref:"ref",mode:"legacy"}]};
    if(sql.includes("platform_settings")){if(failed)throw new Error("flag unavailable");return {rows:[]};}
    throw new Error("unexpected database access");
   }} as unknown as import("pg").Client;
   if(failed)await assert.rejects(emailJoinContextOn(db,"opaque",proof),/flag unavailable/);
   else assert.equal(await emailJoinContextOn(db,"opaque",proof),null);
   assert.ok(calls.every(sql=>! /plt59_email_codes|auth\.users|FROM contacts|user_mfa|\bINSERT\b|\bUPDATE\b|audit_log/.test(sql)));
  }
 } finally {if(old===undefined)delete process.env.LINE_PLATFORM_ENABLED;else process.env.LINE_PLATFORM_ENABLED=old;}
});

// Spec-Change: 1124b #319 LINE parity
test("PLT-59 AC5 dead invitation uses generic web copy, no company or action",()=>{
 for (const locale of ["zh-TW", "en"] as const) {
  const company = "祕密物業公司";
  const html = inviteJoinPanel({lineJoin:true,joinDead:true,company},locale)!;
  assert.equal(html.includes(company), false);
  assert.ok(html.includes(makeT(locale)("i_portal_invite_invalid")));
  assert.doesNotMatch(html,/<button\b|plt59-restart|name="emailCode"|name="password"/);
  const expired = inviteJoinPanel({lineJoin:true,joinExpired:true,company},locale)!;
  assert.ok(expired.includes(company));
  assert.match(expired,/plt59-restart/);
 }
});

test("PLT-59 AC5 dead bootstrap without org fields performs no client work", async () => {
 const script = readFileSync("public/line-bootstrap.js", "utf8");
 await runInNewContext(script + '\nrunLinePortal({lineJoin:true,joinDead:true,persona:"tenant"}, null)', {
  document: { getElementById() { return null; } },
  fetch() { throw new Error("dead panel must not fetch"); },
 });
});

test("PLT-59 #319 unified dead entry injects the real panel and performs no portal work", async () => {
 const html = inviteJoinPanel({ lineJoin: true, joinDead: true }, "zh-TW")!;
 const writes: string[] = [], calls: string[] = [], navigations: string[] = [], contextReads: string[] = [], historyWrites: string[] = [];
 const panel = { set innerHTML(value: string) { writes.push(value); } };
 function guardContext<T extends object>(config: T): T {
  return new Proxy(config, {
   get(target, key, receiver) {
    if (key === "orgId" || key === "company") {
     contextReads.push(key);
     throw new Error("dead config must not read organization context");
    }
    return Reflect.get(target, key, receiver);
   },
  });
 }
 const initial = { unified: true, liffId: "test-liff", csrf: "test-proof" };
 const config = guardContext({ ...initial, persona: "tenant", flow: "test-flow", purpose: "invite", lineJoin: true, joinDead: true });
 const sdk = { init: async () => {}, isLoggedIn: () => true, getIDToken: () => "test-id-token" };
 const started = await runInNewContext(script + `
  (async () => {
   const started = await startUnifiedEntry(initial, async () => sdk);
   if (!started) return null;
   // runUnifiedEntry spreads the response config into a new object. Guard that copy too.
   await runLinePortal(guardContext(started.config), started.sdk);
   return started;
  })()
 `, {
  initial, sdk, guardContext, URL, URLSearchParams,
  document: { getElementById: (id: string) => id === "line-panel" ? panel : null },
  location: { href: "https://example.test/liff?portal=tenant&flow=test-flow", assign: (path: string) => navigations.push(path) },
  history: { replaceState: (_state: unknown, _title: string, path: string) => historyWrites.push(path) },
  sessionStorage: { removeItem() {} },
  fetch: async (path: string, options?: { method?: string }) => {
   calls.push((options?.method ?? "GET") + " " + path);
   if (calls.length !== 1 || calls[0] !== "POST /api/line/entry") throw new Error("unexpected request");
   return { ok: true, json: async () => ({ kind: "portal", config, panel: html }) };
  },
 });
 assert.ok(started);
 assert.equal(started.config.joinDead, true);
 assert.deepEqual(writes, [html]);
 assert.deepEqual(calls, ["POST /api/line/entry"]);
 assert.deepEqual(navigations, []);
 assert.deepEqual(historyWrites, []);
 assert.deepEqual(contextReads, []);
});

test("PLT-59 AC8 email panel shows G3 only with company, as literal text", async () => {
 for (const [error, expected] of [
  [{ error: "contact_company", company: "<b> & 公司" }, "請聯絡<b> & 公司。"],
  [{ error: "contact_company" }, "請重新登入或開啟邀請。"],
  [{ error: "account_mismatch", company: "<b>" }, "請重新登入或開啟邀請。"],
 ] as const) {
  const b = browser("send", false, error);
  b.advance(60000);
  await b.send.onclick();
  assert.equal(b.status.hidden, false);
  assert.equal(b.status.textContent, expected);
 }
});

test("PLT-59-AC7 after the right code the card says that this Email can't join here, and offers nothing else", async () => {
 const company = "<b> & 公司", said = [{ company }, {}].map(more => ({ error: "cannot_join", ...more }));
 for (const [n, expected] of ["目前無法用這個 Email 加入，請聯絡<b> & 公司。", "請重新登入或開啟邀請。"].entries()) {
  const b = browser("code", false, said[n]), others = [{ hidden: false }, { hidden: false }];
  Object.assign(b.status, { dataset: { ...lineTenantCopy("zh-TW"), cannotJoin: joinEmailCopy("zh-TW").cannotJoin }, parentElement: { children: [...others, b.status] } });
  b.emailCode.value = "123456"; b.consent.checked = b.portalConsent.checked = true;
  await b.form.onsubmit({ preventDefault() {} });
  assert.equal(b.calls.length, 1);
  assert.equal(b.status.textContent, expected);
  assert.equal(b.status.hidden, false);
  assert.deepEqual(others.map(part => part.hidden), [n === 0, n === 0]);
 }
});

test("PLT-76-AC13 a colleague's LINE: with another Email the way to Email stays, else only the company's name", async () => {
 const said = { ...lineTenantCopy("zh-TW"), cannotJoin: "cannot {company}", staffAccount: "account {company}", staffLine: "line {company}", staffLinked: "other Email" };
 for (const [error, expected, way] of [
  [{ error: "staff_line", company: "公司", linked: true }, "other Email", true],
  [{ error: "staff_line", company: "公司" }, "line 公司", false],
  [{ error: "staff_account", company: "公司" }, "account 公司", false],
 ] as const) {
  const b = browser("code", false, error), email = { id: "line-email-way", hidden: true }, other = { hidden: false };
  Object.assign(b.status, { dataset: said, parentElement: { children: [other, email, b.status] } });
  b.emailCode.value = "123456"; b.consent.checked = b.portalConsent.checked = true;
  await b.form.onsubmit({ preventDefault() {} });
  assert.equal(b.status.textContent, expected);
  assert.deepEqual([other.hidden, email.hidden], [true, !way]);
 }
});

test("PLT-59 AC5 expired-page restart uses the normal OAuth start navigation", async () => {
 const navigations: string[] = [], calls: Record<string, string>[] = [];
 const restart = { onclick: undefined as unknown as () => Promise<void> }, status = { hidden: true };
 const config = { lineJoin: true, joinExpired: true, flow: "old-flow", csrf: "proof" };
 runInNewContext(script + "\nrunInviteEmailCode(config);", {
  config, window: {}, document: { getElementById: (id: string) => id === "plt59-restart" ? restart : id === "line-status" ? status : null },
  location: { assign: (path: string) => navigations.push(path) },
  fetch: async (_: string, opts: { body: string }) => { calls.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({ flow: "new-flow" }) }; },
 });
 await restart.onclick();
 assert.deepEqual(calls, [{ flow: "old-flow", csrf: "proof", emailAction: "restart" }]);
 assert.deepEqual(navigations, ["/api/line/login/start?flow=new-flow"]);
 assert.equal(status.hidden, true);
});

test("PLT-59 AC5 error-view expiry reloads the flow instead of showing an error", async () => {
 const navigations: string[] = [], actions: string[] = [];
 const send = { disabled: false, textContent: "", onclick: undefined as unknown as () => Promise<void> };
 const status = { hidden: true };
 const config = { lineJoin: true, verified: true, flow: "current-flow", csrf: "proof", emailCode: { state: "send", resendAt: 0 } };
 runInNewContext(script + "\nrunInviteEmailCode(config);", {
  config, window: {}, document: { getElementById: (id: string) => id === "plt59-send" ? send : id === "line-status" ? status : null },
  location: { pathname: "/t/liff", assign: (path: string) => navigations.push(path) },
  setInterval: () => 1,
  fetch: async (_: string, opts: { body: string }) => {
   const action = JSON.parse(opts.body).emailAction; actions.push(action);
   return { ok: false, json: async () => ({ error: action === "send" ? "resend_wait" : "flow_expired" }) };
  },
 });
 await send.onclick();
 assert.deepEqual(actions, ["send", "view"]);
 assert.deepEqual(navigations, ["/t/liff?flow=current-flow"]);
 assert.equal(status.hidden, true);
});

test("PLT-59 mail failure warns with fixed categories only", async () => {
 const logs: unknown[][] = [], warn = console.warn;
 console.warn = (...args: unknown[]) => { logs.push(args); };
 try {
  const message = joinCodeMessage("", "000000", "");
  assert.equal(await deliverJoinCode(message, async () => ({ ok: false, skipped: true, reason: "opaque provider diagnostics" })), "failed");
  assert.equal(await deliverJoinCode(message, async () => { throw new Error("opaque sender diagnostics"); }), "failed");
  assert.deepEqual(logs, [["plt59 join mail failed: provider_error"], ["plt59 join mail failed: sender_error"]]);
 } finally { console.warn = warn; }
});
