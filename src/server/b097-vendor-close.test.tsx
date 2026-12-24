import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CallTenant, DONE_DRAFT_KEY, VendorDoneForm, VendorTimeCard, createCompleteSaver, createDoneDraft, sha256Case } from "../components/v3/vendor/vendor-done";
import { VendorCaseView } from "../components/v3/vendor/vendor-case";
import { vendorCloseCopy } from "../i18n/lanes/brand-v3-vendor-close";
import { parseCompleteInput, parseReopenInput, parseVendorDone } from "./b097-vendor-close";
import { vendorCaseReportReady, type VendorCase } from "./b105-vendor-case";

const read = (path: string) => readFileSync(path, "utf8");
const UUID = "00000000-0000-4000-8000-000000000001";
const TOKEN = "a".repeat(43);
const messages = { size: "s", type: "t", heic: "h", limit: "l" };

test("approved words are verbatim (RV-DONE 「回報完工・附照片就結案」, RV-TIME 「打電話給租客」, RV-JOB 回報完工)", () => {
  const zh = vendorCloseCopy("zh-TW");
  assert.deepEqual({ ...zh }, {
    report: "回報完工", doneTitle: "回報完工", afterPhotos: "處理後照片", atLeastOne: "至少一張", beforeOptional: "處理前照片（選填）", note: "說明（選填）",
    closeLine: "送出就結案，租客會看到「已完成」。{company} 7 天內可以重開。", submit: "送出完工", cancel: "取消", closedByReport: "已回報完工，本案已結案。",
    timeTitle: "約時間", callTenant: "打電話給租客",
  });
  assert.deepEqual(Object.keys(vendorCloseCopy("en")).sort(), Object.keys(zh).sort());
});

test("request shapes: complete takes a uuid and an optional note (≤500, newlines only); reopen needs a reason", () => {
  assert.deepEqual(parseCompleteInput({ token: TOKEN, requestId: UUID }), { requestId: UUID, note: null });
  assert.deepEqual(parseCompleteInput({ requestId: UUID, note: "  a\r\nb  " }), { requestId: UUID, note: "a\nb" });
  assert.deepEqual(parseCompleteInput({ requestId: UUID, note: "   " }), { requestId: UUID, note: null });
  for (const bad of [null, [], {}, { requestId: "x" }, { requestId: UUID, note: 5 }, { requestId: UUID, note: "x".repeat(501) },
    { requestId: UUID, note: "a\u0007" }, { requestId: UUID, note: "a\u0000b" }, { requestId: UUID, note: "\u0000" }, { requestId: UUID, note: "a\u2028b" }, { requestId: UUID, note: "a\tb" }, { requestId: UUID, extra: 1 }]) {
    assert.equal(parseCompleteInput(bad), null, JSON.stringify(bad));
  }
  const ok = { ticketId: UUID, requestId: UUID, reason: " 還在滴水 " };
  assert.deepEqual(parseReopenInput(ok), { ...ok, reason: "還在滴水" });
  for (const bad of [{ ...ok, reason: "" }, { ...ok, reason: "  " }, { ...ok, reason: "x".repeat(501) }, { ...ok, ticketId: "x" },
    { ...ok, requestId: 1 }, { ...ok, reason: null }, { ...ok, extra: true }, { ...ok, reason: "\u0085" }, { ...ok, reason: "a\u0000b" }]) {
    assert.equal(parseReopenInput(bad), null, JSON.stringify(bad));
  }
});

test("strict view decode: anything unexpected is a read failure", () => {
  const ok = { company: "安居物業", closed: false, accepted: true, afterPhotos: [{ id: UUID, name: "a.jpg" }], closedAt: null, reopenUntil: null, closedByThisJob: false };
  assert.deepEqual(parseVendorDone(ok), ok);
  assert.equal(parseVendorDone({ ...ok, closedAt: "2026-11-16T10:00:00.123+00:00" }).closedAt, "2026-11-16T10:00:00.123+00:00");
  for (const bad of [null, [], { ...ok, closed: "no" }, { ...ok, afterPhotos: [{ id: "x", name: "a" }] }, { ...ok, closedAt: "yesterday" }, { ...ok, company: 1 }]) {
    assert.throws(() => parseVendorDone(bad), JSON.stringify(bad));
  }
});

test("saver: double-submit guard; same note keeps its request id, an edited note or a conflict gets a new one; closed counts as done", async () => {
  let n = 0, done = 0;
  const bodies: Array<{ requestId: string; note: string | null; token: string }> = [];
  const responses: Array<Error | { status: number; body: unknown }> = [new Error("offline"), { status: 422, body: { status: "rejected_no_photo" } },
    { status: 409, body: { status: "rejected_conflict" } }, { status: 503, body: { status: "busy" } }, { status: 200, body: { status: "recorded" } },
    { status: 409, body: { status: "rejected_closed" } }, { status: 409, body: { status: "rejected_state" } }];
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const saver = createCompleteSaver({ fetch: async (url, init) => {
    assert.equal(url, "/api/vendor-jobs/case-complete");
    await gate; bodies.push(JSON.parse(String(init.body)));
    const next = responses.shift()!; if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body), { status: next.status });
  }, done: () => { done++; }, newId: () => `id-${++n}` });
  const first = saver.submit(TOKEN, " 好了 ");
  assert.equal(await saver.submit(TOKEN, "好了"), "busy");
  release();
  assert.equal(await first, "failed");
  assert.equal(await saver.submit(TOKEN, "好了"), "no_photo");
  assert.equal(await saver.submit(TOKEN, "改了"), "failed", "conflict");
  assert.equal(await saver.submit(TOKEN, "改了"), "failed", "busy server");
  assert.equal(await saver.submit(TOKEN, "改了"), "saved");
  assert.equal(await saver.submit(TOKEN, "改了"), "closed");
  assert.equal(await saver.submit(TOKEN, "改了"), "estimate", "MGT-206-AC1: the estimate holds it; nothing is done or cleared");
  assert.equal(done, 2);
  assert.deepEqual(bodies.map(b => [b.requestId, b.note]), [["id-1", "好了"], ["id-1", "好了"], ["id-2", "改了"], ["id-3", "改了"], ["id-3", "改了"], ["id-3", "改了"], ["id-3", "改了"]]);
  assert.ok(bodies.every(b => b.token === TOKEN));
});

test("RV-DONE: 處理後照片 with 至少一張, outline upload, 說明（選填）, the close sentence, one solid 送出完工 (disabled with no photo), text 取消", () => {
  const empty = renderToStaticMarkup(<VendorDoneForm locale="zh-TW" token={TOKEN} company="安居物業" photos={[]} messages={messages} />);
  for (const text of [">回報完工<", "處理後照片", ">至少一張<", ">說明（選填）<", "送出就結案，租客會看到「已完成」。安居物業 7 天內可以重開。", ">送出完工<", ">取消<", "上傳處理後照片", "處理前照片（選填）", "上傳處理前照片"]) {
    assert.ok(empty.includes(text), text);
  }
  assert.equal((empty.match(/class="v-token-primary/g) ?? []).length, 1);
  assert.match(empty, /<label class="v-token-secondary v-case-block"[^>]*>上傳處理後照片<\/label>/);
  assert.match(empty, /<button type="submit" class="v-token-primary v-case-block" disabled=""/);
  assert.match(empty, new RegExp(`<a class="v-case-text v-case-block v-done-cancel" href="/v/${TOKEN}">取消</a>`));
  assert.match(empty, /<textarea[^>]*maxLength="500"/);
  assert.doesNotMatch(empty, /role="alert"|已回報，待公司核對|✓|v-case-tick/, "no error before a send; no 待公司核對; no completion tick (VEN-29-AC3)");
  const html = renderToStaticMarkup(<VendorDoneForm locale="zh-TW" token={TOKEN} company="安居物業" photos={[{ id: UUID, name: "天花板_修好.jpg" }]} messages={messages} />);
  assert.ok(html.includes("天花板_修好.jpg") && html.includes(`/api/vendor-jobs/${TOKEN}/photos/${UUID}`));
  assert.doesNotMatch(html, /<button type="submit" class="v-token-primary v-case-block" disabled=""/);
  // R8 RV-DONE-OPT: the only required photo is the after photo supplied above.
  assert.match(html, /處理前照片（選填）/);
  const source = read("src/components/v3/vendor/vendor-done.tsx");
  assert.match(source, /if \(!ready \|\| state === "pending"\) return;/);
  assert.match(source, /state === "failed" \? <div className="v-case-error" role="alert">/, "GS-02: the failure keeps photos and note, with 再試一次");
});

test("RV-JOB: 回報完工 is the solid primary only on an open accepted case with a 處理前 photo; RV-TIME: 打電話給租客 is a tel: outline", () => {
  const base: VendorCase = { company: "x", closed: false, decision: "accepted", agreedCompletionOn: null, scheduledOn: null, ownerWaitVersion: null, estimates: false, photos: [], estimate: null };
  const before = { id: UUID, name: "a", phase: "before" as const, viewable: true }, after = { ...before, phase: "after" as const };
  assert.equal(vendorCaseReportReady(base), false);
  assert.equal(vendorCaseReportReady({ ...base, photos: [after] }), false, "an after photo alone is not the 拍處理前照片 step");
  assert.equal(vendorCaseReportReady({ ...base, photos: [before] }), true);
  for (const off of [{ closed: true }, { decision: null }, { decision: "declined" as const }, { ownerWaitVersion: 2 }]) {
    assert.equal(vendorCaseReportReady({ ...base, ...off, photos: [before] }), false, JSON.stringify(off));
  }
  const props = { locale: "zh-TW" as const, token: TOKEN, heading: "h", company: "x", stage: "open" as const, presetDate: null, scheduledOn: null, ownerWaitVersion: null, estimates: false };
  assert.doesNotMatch(renderToStaticMarkup(<VendorCaseView {...props} />), /回報完工/);
  assert.match(renderToStaticMarkup(<VendorCaseView {...props} report />), new RegExp(`<a class="v-token-primary v-case-block" href="/v/${TOKEN}/done" data-testid="vendor-case-report">回報完工</a>`));
  assert.doesNotMatch(renderToStaticMarkup(<VendorCaseView {...props} stage="closed" report />), /回報完工/);
  assert.equal(renderToStaticMarkup(<CallTenant locale="zh-TW" phone="+886912345678" />),
    '<a class="v-token-secondary v-case-block" href="tel:+886912345678" data-testid="vendor-call-tenant">打電話給租客</a>');
});

test("MGT-206-AC1: 回報完工 stands under 其他 whatever the visit or a reported cost; an estimate leaves the reason and no link", () => {
  const props = { locale: "zh-TW" as const, token: TOKEN, heading: "h", company: "x", stage: "open" as const, presetDate: null, scheduledOn: null, ownerWaitVersion: null, estimates: false };
  const row = (over: Partial<Parameters<typeof VendorCaseView>[0]>) => renderToStaticMarkup(<VendorCaseView {...props} {...over} />)
    .match(/<li class="v-case-completion"[^>]*>(.*?)<\/li>/)?.[1] ?? null;
  const link = `<a href="/v/${TOKEN}/done">回報完工</a>`;
  assert.equal(row({ completion: { need: null } }), link);
  assert.equal(row({ completion: { need: "photo" } }), `${link}<p class="v-case-help">處理後照片　至少一張</p>`);
  // The visit couldn't be read, the company checks a cost already reported, or the case was opened again: the row stays.
  assert.equal(row({ completion: { need: null }, visitUnavailable: true }), link);
  for (const relay of ["confirm_cost", "report_cost"] as const) assert.equal(row({ completion: { need: null }, relay }), link, relay);
  assert.equal(row({ completion: { need: null }, reopened: { date: "12/1", reason: "漏水" } }), link);
  assert.equal(row({ completion: { need: null }, relay: "dispatch" }), null, "the company dispatches again");
  assert.equal(row({ completion: null }), null);
  // Exactly one 「回報完工」, whether or not the big button is drawn: with `report` it is the button, unless something holds the button back.
  const places = (over: Partial<Parameters<typeof VendorCaseView>[0]>) => { const html = renderToStaticMarkup(<VendorCaseView {...props} report completion={{ need: "photo" }} {...over} />);
    assert.equal(html.split(">回報完工<").length - 1, 1); return [html.includes('data-testid="vendor-case-report"'), html.includes('class="v-case-completion"')]; };
  assert.deepEqual(places({}), [true, false]);
  for (const over of [{ report: false }, { visitUnavailable: true }, { relay: "confirm_cost" as const }, { reopened: { date: "12/1", reason: "漏水" } }]) assert.deepEqual(places(over), [false, true]);
  for (const [need, text] of [["pending_approval", "金額超過門檻，要等屋主核准才能開工。"], ["rejected", "屋主退回了估價"], ["more_information", "屋主要求補充資料"]] as const) {
    assert.equal(row({ stage: need === "pending_approval" ? "owner_wait" : "open", completion: { need } }), `<span>回報完工</span><p class="v-case-help">${text}</p>`);
  }
});

test("styles scoped with 44px targets; no outbound and no LINE in B-097/B-098 files", () => {
  const css = read("public/brand/v3/vendor-close.css");
  for (const line of css.split("\n").filter(line => line.includes("{"))) assert.match(line, /^\.v-token-v3 \.v-done /, line);
  assert.match(css, /\.v-done-cancel \{[^}]*min-height: 44px/);
  assert.doesNotMatch(css, /var\(--fs-/);
  for (const file of ["src/server/b097-vendor-close.ts", "src/server/b098-vendor-phone.ts", "src/app/api/vendor-jobs/case-complete/route.ts",
    "src/app/api/repairs/reopen/route.ts", "src/components/v3/vendor/vendor-done.tsx", "src/app/v/[token]/done/page.tsx", "src/app/v/[token]/time/page.tsx",
    "supabase/migrations/20261116250000_b097_vendor_close.sql"]) {
    assert.doesNotMatch(read(file), /line\/(?:push|messaging)|pushMessage|sendSms|sendEmail|twilio|outbox|notification_events|net\.http|fetch\("https?:/, file);
  }
  const sql = read("supabase/migrations/20261116250000_b097_vendor_close.sql");
  assert.match(sql, /a\.phase='after' AND NOT a\.is_internal/, "LPQ-25 item 3: explicit 處理後 only");
  assert.doesNotMatch(sql.replace(/--[^\n]*/g, ""), /phase IS NULL/, "a NULL-phase upload never counts");
  assert.match(sql, /interval '168 hours'/);
  assert.match(read("src/server/b097-vendor-close.ts"), /const CONTROL = \/\[\\u0000-/, "NUL is refused in TS");
  assert.match(read("src/server/b097-vendor-close.ts"), /"22021" \|\| sqlState\(error\) === "22P05"/, "a NUL that reaches SQL is invalid input, not a 500");
  assert.doesNotMatch(read("src/app/api/vendor-jobs/case-complete/route.ts"), /request\.(?:text|json)\(\)/);
});

test("LPQ-26: the RV-DONE note survives the upload reload as a tab draft for this case only; the token is never stored", async () => {
  const data = new Map<string, string>();
  const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); } };
  const OTHER = "b".repeat(43);
  const mount = (token: string, digest?: (t: string) => Promise<string>) => createDoneDraft({ store: () => store, token, digest });
  const deferred = () => { let release!: () => void; const gate = new Promise<void>(r => { release = r; }); return { gate, release }; };
  // Page before the upload: mount, type. After window.location.reload(): a new mount on the same tab restores it.
  const before = mount(TOKEN);
  assert.equal(await before.ready, "", "no draft yet");
  before.save("已更換止水墊片\n明天再看一次");
  assert.equal(await mount(TOKEN).ready, "已更換止水墊片\n明天再看一次", "restored after the reload");
  assert.equal(await mount(OTHER).ready, "", "another case never gets this draft");
  assert.deepEqual([...data.keys()], [DONE_DRAFT_KEY]);
  assert.ok(![...data.values()].some(v => v.includes(TOKEN)), "the bearer token is not written to storage");
  assert.equal(JSON.parse(data.get(DONE_DRAFT_KEY)!).c, await sha256Case(TOKEN), "keyed by the full SHA-256");
  assert.match(await sha256Case(TOKEN), /^[0-9a-f]{64}$/);
  // Codex r1 BLOCKING: the 32-bit hash collided for these two tokens. The full digest separates them.
  const A = "vAYDK-xwghAemghu05SczB2u0X6GFAU7K91Nb3ki2zU", B = "jnl8QgXkNyIWXPKoon9Ci2udBXC5gpKhUrc3o9t1ACQ";
  assert.notEqual(await sha256Case(A), await sha256Case(B));
  const a = mount(A); await a.ready; a.save("A 的私人說明");
  assert.equal(await mount(B).ready, "", "case B never restores case A's note");
  // Codex r2 BLOCKING: text typed while B's key is still resolving belongs to B only (a B controller can only
  // ever write under B), and A's record is replaced, never read back as B's.
  const slowB = deferred(), b = mount(B, async t => { await slowB.gate; return sha256Case(t); });
  b.save("B 的說明"); slowB.release();
  assert.equal(await b.ready, "B 的說明", "typed text wins over any stored draft");
  assert.equal(JSON.parse(data.get(DONE_DRAFT_KEY)!).c, await sha256Case(B));
  assert.equal(await mount(B).ready, "B 的說明"); assert.equal(await mount(A).ready, "", "one draft per tab");
  // Codex r2 SHOULD: clear() (sent or 取消) drops pending text; a key resolving afterwards writes nothing.
  const slowC = deferred(), c = mount(TOKEN, async t => { await slowC.gate; return sha256Case(t); });
  c.save("要取消的說明"); c.clear(); slowC.release();
  assert.equal(await c.ready, ""); assert.equal(data.size, 0, "a cancelled note is not recreated");
  c.save("after clear"); assert.equal(data.size, 0, "a cleared controller never writes again");
  // Emptied note, send and 取消 leave no draft; bad records are ignored.
  const d = mount(TOKEN); await d.ready;
  d.save("x"); d.save(""); assert.equal(data.size, 0, "an emptied note leaves no draft");
  d.save("x"); d.clear(); assert.equal(await mount(TOKEN).ready, "", "cleared on send/cancel");
  data.set(DONE_DRAFT_KEY, "{not json"); assert.equal(await mount(TOKEN).ready, "");
  data.set(DONE_DRAFT_KEY, JSON.stringify({ c: await sha256Case(TOKEN), note: 7 })); assert.equal(await mount(TOKEN).ready, "");
  data.clear();
  // Private mode: storage or digest that throws keeps no draft and never breaks the form.
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } };
  const e = createDoneDraft({ store: () => broken, token: TOKEN }); assert.equal(await e.ready, "");
  assert.doesNotThrow(() => { e.save("x"); e.clear(); });
  assert.equal(await createDoneDraft({ store: () => null, token: TOKEN }).ready, "");
  const noDigest = mount(TOKEN, async () => { throw new Error("no subtle"); }); noDigest.save("typed");
  assert.equal(await noDigest.ready, "typed", "without a digest the typed text stays on screen; nothing is stored");
  assert.equal(data.size, 0);
  // Wiring: one form per case (keyed by token); written on every keystroke, restored after mount (not during
  // render), cleared on send and on 取消.
  const source = read("src/components/v3/vendor/vendor-done.tsx");
  assert.match(source, /export function VendorDoneForm\(props: DoneFormProps\) \{\n  return <DoneForm key=\{props\.token\} \{\.\.\.props\} \/>;/);
  assert.match(source, /useState\(\(\) => createDoneDraft\(\{ store: tabStore, token \}\)\)/);
  assert.match(source, /onChange=\{event => \{ edited\.current = true; setNote\(event\.target\.value\); draft\.save\(event\.target\.value\)/);
  // Codex r3: digest resolved -> vendor types -> restore callback runs: the typed text is never replaced.
  assert.match(source, /useEffect\(\(\) => \{ let live = true; void draft\.ready\.then\(text => \{ if \(live && text && !edited\.current\) setNote\(text\); \}\); return \(\) => \{ live = false; \}; \}, \[draft\]\)/);
  assert.match(source, /done: \(\) => \{ draft\.clear\(\); window\.location\.assign\(path\); \}/);
  assert.match(source, /v-done-cancel" href=\{path\} onClick=\{\(\) => \{ if \(!held\.current\) draft\.clear\(\); \}\}/, "kept only after an estimate's refusal (MGT-206-AC1)");
  assert.doesNotMatch(source, /localStorage/, "tab-scoped only");
  const empty = renderToStaticMarkup(<VendorDoneForm locale="zh-TW" token={TOKEN} company="x" photos={[]} messages={messages} />);
  assert.match(empty, /<textarea[^>]*><\/textarea>/, "server HTML starts with an empty note (no hydration mismatch)");
});

test("LPQ-26: RV-TIME draws no empty card without a tenant phone; each photo tile names its file once", () => {
  assert.equal(renderToStaticMarkup(<VendorTimeCard locale="zh-TW" phone={null} />), "");
  assert.equal(renderToStaticMarkup(<VendorTimeCard locale="zh-TW" phone="+886912345678" />),
    '<section class="v-token-card v-case-card" data-testid="vendor-time"><a class="v-token-secondary v-case-block" href="tel:+886912345678" data-testid="vendor-call-tenant">打電話給租客</a></section>');
  assert.match(read("src/app/v/[token]/time/page.tsx"), /<VendorTimeCard locale=\{prefs\.locale\} phone=\{phone\.phone\} \/>/);
  const html = renderToStaticMarkup(<VendorDoneForm locale="zh-TW" token={TOKEN} company="x" photos={[{ id: UUID, name: "天花板_修好.jpg" }]} messages={messages} />);
  assert.equal(html.split("天花板_修好.jpg").length - 1, 1, "alt and caption do not both repeat the file name");
  assert.match(html, /<img src="[^"]+" alt=""\/><span>天花板_修好\.jpg<\/span>/);
});
