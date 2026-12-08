import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { Button, buttonClass } from "./button";
import { Card, Divider, KitRegion } from "./card";
import { DataTable, ListRow, ListRows } from "./data-table";
import { EmptyState } from "./empty-state";
import { Field, FieldRow, KitForm, OptionCards, ReadOnlyField, fieldIds, focusFirstError } from "./field";
import { Notice } from "./notice";
import { Mark, OptionPills, StatusPill } from "./pill";
import { nextRadioIndex, tabStopIndex } from "./roving";
import { Skeleton, SkeletonRegion } from "./skeleton";
import { TOAST_MS, ToastRegion, ToastView, isNavigationKey } from "./toast";
import { kitGalleryAdmitted } from "./admission";
import { kitCopy, kitGalleryCopy } from "../../../i18n/lanes/brand-v3-kit";

// Brand 3.0 basic components: hub 07-brand/brand-3.0-1113/components-basic-spec.md §2–§7 (PROPOSED). Server-rendered
// markup and attribute contracts; keyboard, focus, timer and layout behaviour run mounted in
// src/server/brand-v3-kit.test.tsx.
Object.assign(globalThis, { React });
const attrs = (html: string, tag: string) => [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>`, "g"))].map(m => m[0]);

test("§2.1 Button: four variants, sizes and block map to scoped kit classes; no arrow, spinner or shadow markup", () => {
  for (const variant of ["solid", "outline", "text", "danger"] as const) {
    const html = render(<Button variant={variant}>確認已繳款</Button>);
    assert.match(html, new RegExp(`^<button class="v3k v3k-btn v3k-btn-${variant}" type="button">確認已繳款</button>$`));
  }
  assert.equal(buttonClass({}), "v3k v3k-btn v3k-btn-solid");
  assert.equal(buttonClass({ variant: "outline", size: "sm", block: true }), "v3k v3k-btn v3k-btn-outline v3k-btn-sm v3k-btn-block");
  const html = render(<Button>確認已繳款</Button>);
  assert.doesNotMatch(html, /→|svg|spinner|aria-disabled|aria-busy/);
  const submit = render(<Button type="submit" name="a" value="b" form="f">送出</Button>);
  for (const attr of ['type="submit"', 'form="f"', 'name="a"', 'value="b"']) assert.ok(submit.includes(attr), attr);
});

test("§2.1 Button disabled: aria-disabled, never the disabled attribute, stays focusable and points to its reason", () => {
  const html = render(<Button disabled describedBy="why">確認已繳款</Button>);
  assert.match(html, /aria-disabled="true"/);
  assert.match(html, /aria-describedby="why"/);
  assert.doesNotMatch(html, /\sdisabled(=|\s|>)/);
  assert.doesNotMatch(html, /tabindex="-1"/);
  const link = render(<Button href="/m" disabled>修改</Button>);
  assert.match(link, /^<a class="v3k v3k-btn v3k-btn-solid" aria-disabled="true" href="\/m">修改<\/a>$/);
});

test("§2.1 Button busy: aria-busy, both labels share one cell so the width never changes, no spinner", () => {
  const busy = render(<Button busy busyLabel="儲存中…">先存草稿</Button>);
  assert.match(busy, /aria-busy="true"/);
  assert.doesNotMatch(busy, /aria-disabled/);
  assert.ok(busy.includes('<span class="v3k-btn-labels"><span class="v3k-btn-idle">先存草稿</span><span class="v3k-btn-busy">儲存中…</span></span>'));
  const idle = render(<Button busyLabel="儲存中…">先存草稿</Button>);
  assert.doesNotMatch(idle, /aria-busy/);
  assert.ok(idle.includes('<span class="v3k-btn-busy">儲存中…</span>'), "idle renders the busy text hidden, so the width is the wider of the two");
});

test("§2.2 status tag reuses the one status → tone map (icon per tone, grey without icon, not interactive)", () => {
  assert.match(render(<StatusPill status="逾期未繳" />), /class="v3-wide-status v3-wide-danger"[^>]*>.*data-status-icon="i-alert"/);
  const mute = render(<StatusPill status="草稿" />);
  assert.match(mute, /v3-wide-mute/);
  assert.doesNotMatch(mute, /svg/);
  assert.equal(render(<StatusPill status="未列狀態" fallback={<span>原文字</span>} />), "<span>原文字</span>");
  // Ron via the Design Session (hub #251): 「目前此筆」, grey, no icon.
  const mark = render(<Mark>{kitCopy.currentMark}</Mark>);
  assert.equal(kitCopy.currentMark, "目前此筆");
  assert.match(mark, /^<span class="v3k v3-wide-status v3-wide-mute" data-kit-mark="">目前此筆<\/span>$/);
  assert.doesNotMatch(mark, /svg/);
  assert.doesNotMatch(mark + mute, /<(button|a)\b|tabindex/);
});

test("§2.2 option pills: radiogroup, role=radio + aria-checked, only the checked radio is in the Tab order", () => {
  const options = [{ value: "renew", label: "要續約" }, { value: "decline", label: "不續約" }, { value: "undecided", label: "尚未決定" }];
  const html = render(<OptionPills labelledBy="intent" options={options} defaultValue="decline" name="intent" />);
  assert.match(html, /^<div class="v3k v3k-opts" role="radiogroup" aria-labelledby="intent">/);
  const radios = attrs(html, "button");
  assert.equal(radios.length, 3);
  assert.deepEqual(radios.map(r => /role="radio"/.test(r)), [true, true, true]);
  assert.deepEqual(radios.map(r => r.match(/aria-checked="(\w+)"/)?.[1]), ["false", "true", "false"]);
  assert.deepEqual(radios.map(r => r.match(/tabindex="(-?\d)"/)?.[1]), ["-1", "0", "-1"]);
  assert.match(html, /<input type="hidden" name="intent" value="decline"\/>/);
  const none = attrs(render(<OptionPills label="意向" options={options} />), "button");
  assert.deepEqual(none.map(r => r.match(/tabindex="(-?\d)"/)?.[1]), ["0", "-1", "-1"], "nothing chosen: the first radio is the tab stop");
  assert.match(render(<OptionPills label="意向" options={options} />), /aria-label="意向"/);
});

test("§2.2 / §4 roving keyboard model: arrows wrap, Home/End jump, other keys do nothing", () => {
  assert.equal(nextRadioIndex("ArrowRight", 0, 3), 1);
  assert.equal(nextRadioIndex("ArrowDown", 2, 3), 0);
  assert.equal(nextRadioIndex("ArrowLeft", 0, 3), 2);
  assert.equal(nextRadioIndex("ArrowUp", 1, 3), 0);
  assert.equal(nextRadioIndex("Home", 2, 3), 0);
  assert.equal(nextRadioIndex("End", 0, 3), 2);
  assert.equal(nextRadioIndex("Tab", 0, 3), null);
  assert.equal(nextRadioIndex("ArrowRight", 0, 0), null);
  assert.equal(tabStopIndex(["a", "b"], "b"), 1);
  assert.equal(tabStopIndex(["a", "b"], "z"), 0);
  assert.equal(tabStopIndex(["a", "b"], null), 0);
});

test("§3 Card: shadow card with an optional h2 title that names it; flush; divider; region container", () => {
  const html = render(<Card title="租客資料" titleId="t1"><p>x</p></Card>);
  assert.equal(html, '<section class="v3k v3k-card" aria-labelledby="t1"><h2 class="v3k-card-title" id="t1">租客資料</h2><p>x</p></section>');
  assert.equal(render(<Card flush label="租客資料"><p>x</p></Card>), '<section class="v3k v3k-card v3k-card-flush" aria-label="租客資料"><p>x</p></section>');
  assert.equal(render(<Divider />), '<hr class="v3k v3k-divider"/>');
  assert.equal(render(<KitRegion><p>x</p></KitRegion>), '<div class="v3k v3k-region"><p>x</p></div>');
});

test("§4 Field: label above with the approved marker as plain text, help linked by aria-describedby", () => {
  const html = render(<Field id="f" label="金額" mark={kitCopy.required} help="請輸入 5 位數字" input={{ name: "amount", inputMode: "numeric" }} />);
  assert.ok(html.includes('<label class="v3k-field-label" for="f" id="f-label">金額<span class="v3k-field-mark">（必填）</span></label>'));
  const input = attrs(html, "input")[0];
  for (const attr of ['name="amount"', 'inputMode="numeric"', 'id="f"', 'class="v3k-input"', 'aria-describedby="f-help"']) assert.ok(input.includes(attr), attr);
  assert.match(html, /<p class="v3k-field-help" id="f-help">請輸入 5 位數字<\/p>/);
  assert.doesNotMatch(html, /aria-invalid|disabled|readonly/i);
  assert.deepEqual(fieldIds("x"), { help: "x-help", error: "x-error", label: "x-label" });
  assert.equal(kitCopy.required, "（必填）");
  assert.equal(kitCopy.optional, "（選填）");
});

test("§4 Field error: aria-invalid, the error replaces the help, i-alert icon, linked by aria-describedby", () => {
  const html = render(<Field id="f" label="帳號末五碼" help="請輸入 5 位數字" error="末五碼請輸入 5 位數字" input={{ defaultValue: "123" }} />);
  const input = attrs(html, "input")[0];
  for (const attr of ['value="123"', 'aria-invalid="true"', 'aria-describedby="f-error"']) assert.ok(input.includes(attr), attr);
  assert.match(html, /<p class="v3k-field-error" id="f-error"><svg data-kit-icon="i-alert"[^>]*aria-hidden="true"[^>]*>.*<\/svg>末五碼請輸入 5 位數字<\/p>/);
  assert.doesNotMatch(html, /f-help|v3k-field-help/);
  const area = render(<Field id="n" label="備註" mark={kitCopy.optional} multiline area={{ defaultValue: "" }} />);
  assert.match(area, /<textarea id="n" class="v3k-input"><\/textarea>/);
});

test("§4 Field: native grouped select uses kit label/input/help; durable retry locks the controls", () => {
  const options = <optgroup label="甲物件"><option value="a">甲物件 101</option></optgroup>;
  const html = render(<Field id="unit" label="單位" mark={kitCopy.required} help="已依前一頁帶入，可修改。"
    select={{ required: true, defaultValue: "a", children: options }} />);
  assert.match(html, /<label class="v3k-field-label" for="unit" id="unit-label">單位<span class="v3k-field-mark">（必填）<\/span><\/label>/);
  const select = attrs(html, "select")[0];
  for (const attr of ['required=""', 'id="unit"', 'class="v3k-input"', 'aria-describedby="unit-help"']) assert.ok(select.includes(attr), attr);
  assert.match(html, /<optgroup label="甲物件"><option value="a" selected="">甲物件 101<\/option><\/optgroup>/);
  assert.doesNotMatch(select, /disabled/);
  const locked = render(<Field id="unit" label="單位" locked select={{ defaultValue: "a", children: options }} />);
  assert.match(attrs(locked, "select")[0], /disabled=""/);
  const lockedText = render(<Field id="description" label="發生什麼事" locked input={{ maxLength: 200, defaultValue: "漏水" }} />);
  for (const attr of ['maxLength="200"', 'disabled=""', 'value="漏水"']) assert.ok(attrs(lockedText, "input")[0].includes(attr), attr);
});

test("§4 read-only is plain text with its label, never a disabled input; FieldRow groups columns", () => {
  const html = render(<ReadOnlyField id="d" label="繳款日期">2026-11-05</ReadOnlyField>);
  assert.equal(html, '<dl class="v3k v3k-field" data-kit-field="d" data-readonly=""><dt class="v3k-field-label" id="d-label">繳款日期</dt><dd class="v3k-field-value">2026-11-05</dd></dl>');
  assert.doesNotMatch(html, /<input|disabled/);
  assert.equal(render(<FieldRow><span /></FieldRow>), '<div class="v3k v3k-field-row"><span></span></div>');
});

test("§4 option cards: radiogroup named by its label, dot + text (not colour only), descriptions linked", () => {
  const html = render(<OptionCards id="v" label="師傅來的時候" defaultValue="home" name="visit"
    options={[{ value: "home", label: "我會在家，請先與我約定時間" }, { value: "entry", label: "我不在也可以進來（授權進入）", description: "僅限此件報修，可隨時取消。" }]} />);
  assert.match(html, /<span class="v3k-field-label" id="v-label">師傅來的時候<\/span><div class="v3k-optcards" role="radiogroup" aria-labelledby="v-label">/);
  const radios = attrs(html, "button");
  assert.deepEqual(radios.map(r => r.match(/aria-checked="(\w+)"/)?.[1]), ["true", "false"]);
  assert.deepEqual(radios.map(r => r.match(/tabindex="(-?\d)"/)?.[1]), ["0", "-1"]);
  assert.match(radios[1], /aria-describedby="v-entry-desc"/);
  assert.match(html, /<span class="v3k-optcard-desc" id="v-entry-desc">僅限此件報修，可隨時取消。<\/span>/);
  assert.equal((html.match(/class="v3k-optcard-dot" aria-hidden="true"/g) ?? []).length, 2);
  assert.match(html, /<input type="hidden" name="visit" value="home"\/>/);
});

test("§4 focusFirstError focuses the first aria-invalid control in document order", () => {
  const focused: string[] = [];
  const first = { focus: () => focused.push("first") } as unknown as HTMLElement;
  const root = { querySelector: (selector: string) => { assert.equal(selector, '[aria-invalid="true"]'); return first; } } as unknown as ParentNode;
  assert.equal(focusFirstError(root), first);
  assert.deepEqual(focused, ["first"]);
  assert.equal(focusFirstError({ querySelector: () => null } as unknown as ParentNode), null);
  assert.equal(focusFirstError(null), null);
});

test("§4 whole-form failure: the approved sentence and retry above the fields, announced, inputs untouched", () => {
  const html = render(<KitForm aria-label="確認已繳款" formError={{ message: "沒有存成功，請再試一次。", retryLabel: "再試一次", onRetry: () => undefined }}>
    <Field id="a" label="金額" input={{ defaultValue: "18000" }} /></KitForm>);
  assert.match(html, /^<form class="v3k v3k-fields" noValidate="" aria-label="確認已繳款"><div class="v3k v3k-notice v3k-notice-danger" role="alert">/);
  assert.ok(html.indexOf("沒有存成功，請再試一次。") < html.indexOf("<input"));
  assert.match(html, /<button type="button" class="v3k v3k-btn v3k-btn-text">再試一次<\/button>/);
  assert.match(html, /value="18000"/);
  assert.doesNotMatch(render(<KitForm><span /></KitForm>), /v3k-notice/);
});

test("§5 DataTable: one ResponsiveList entry, flush card, white sticky header, numbers right, dense from 8 columns", () => {
  const columns = [{ key: "a", label: "物件・租客" }, { key: "b", label: "應繳", numeric: true }];
  const html = render(<DataTable label="狀態" columns={columns} rows={[{ key: "r", sub: "陳怡君", cells: { a: "信義路", b: "NT$18,000" } }]}
    total={{ label: "合計（1 筆）", cells: { b: "NT$18,000" } }} />);
  assert.match(html, /^<section class="v3k v3k-card v3k-card-flush v3-wide-container">/);
  assert.match(html, /<div class="v3-wide-only"><table class="v3k-table" aria-label="狀態">/);
  assert.match(html, /<th scope="col">物件・租客<\/th><th scope="col" class="v3k-num">應繳<\/th>/);
  assert.match(html, /<tr class="v3k-tr-2"><td>信義路<span class="v3k-cell-sub">陳怡君<\/span><\/td><td class="v3k-num">NT\$18,000<\/td><\/tr>/);
  assert.match(html, /<tfoot><tr><td>合計（1 筆）<\/td><td class="v3k-num">NT\$18,000<\/td><\/tr><\/tfoot>/);
  assert.match(html, /<ul class="v3-narrow-only v3k-rows" aria-label="狀態"><li class="v3k v3k-row v3k-row-2">/);
  assert.match(html, /<span class="v3k-row-cells"><span class="v3k-row-cell"><span class="v3k-sr">應繳<\/span>NT\$18,000<\/span><\/span>/);
  const dense = render(<DataTable label="x" columns={Array.from({ length: 8 }, (_, i) => ({ key: `c${i}`, label: `c${i}` }))} rows={[]} />);
  assert.match(dense, /class="v3k-table v3k-table-dense"/);
  assert.doesNotMatch(html, /aria-sort|type="checkbox"|<button/);
});

test("§5 list rows: one line and two lines", () => {
  assert.equal(render(<ListRows><ListRow title="陳怡君" /></ListRows>), '<ul class="v3k v3k-rows"><li class="v3k v3k-row"><span class="v3k-row-main"><span class="v3k-row-title">陳怡君</span></span></li></ul>');
  assert.match(render(<ListRow title="a" sub="b" />), /^<li class="v3k v3k-row v3k-row-2">.*<span class="v3k-cell-sub">b<\/span>/);
});

test("§6.1 EmptyState: drawing, one reason, at most one action, page and card sizes", () => {
  const page = render(<EmptyState illustration="06" reason="租客傳來的訊息將顯示於此。" />);
  assert.match(page, /^<div class="v3k v3k-empty"><svg class="v3-illustration" data-v3-illustration="06"[^>]*aria-hidden="true"/);
  assert.match(page, /<p class="v3k-empty-reason">租客傳來的訊息將顯示於此。<\/p><\/div>$/);
  const card = render(<EmptyState size="card" illustration="22" reason="尚無點交紀錄。" action={<Button>清除搜尋</Button>} />);
  assert.match(card, /^<div class="v3k v3k-empty v3k-empty-card"><svg class="v3-illustration es-compact"/);
  assert.equal((card.match(/<button/g) ?? []).length, 1);
  assert.doesNotMatch(page, /#[0-9a-f]{3,6}|white/i);
});

test("§6.2 Toast: always-mounted polite status region, one toast, undo as a text button, no close ×", () => {
  assert.equal(TOAST_MS, 4000);
  const empty = render(<ToastRegion toast={null} onDone={() => undefined} />);
  assert.equal(empty, '<div class="v3k v3k-toast-region" role="status" aria-live="polite"></div>');
  const one = render(<ToastRegion toast={{ id: 1, text: "草稿已儲存" }} onDone={() => undefined} />);
  assert.match(one, /<div class="v3k-toast" data-toast="1"><span>草稿已儲存<\/span><\/div>/);
  const undo = render(<ToastView toast={{ id: 2, text: "已移除檔案", action: { label: "復原", onAction: () => undefined } }} />);
  assert.match(undo, /<span>已移除檔案<\/span><button type="button" class="v3k v3k-btn v3k-btn-text">復原<\/button>/);
  assert.doesNotMatch(one + undo, /×|aria-label="關閉"/);
});

test("§6.2 Notice: four tones with soft fills and icons; announced only when asked; dismiss only when given", () => {
  for (const [tone, icon] of [["info", "i-prog"], ["warn", "i-wait"], ["danger", "i-alert"], ["ok", "i-ok"]] as const) {
    const html = render(<Notice tone={tone}>x</Notice>);
    assert.match(html, new RegExp(`^<div class="v3k v3k-notice v3k-notice-${tone}"><svg class="v3k-notice-icon" data-kit-icon="${icon}"`));
    assert.doesNotMatch(html, /role=|<button/);
  }
  assert.match(render(<Notice tone="danger" live="assertive">x</Notice>), /role="alert"/);
  assert.match(render(<Notice tone="info" live="polite">x</Notice>), /role="status"/);
  assert.match(render(<Notice tone="info" dismiss={{ label: "關閉", onDismiss: () => undefined }}>x</Notice>), />關閉<\/button>/);
});

test("§7 Skeleton: line / block / rows, decorative, delayed 300ms by default, no text, region is aria-busy", () => {
  assert.equal(render(<Skeleton kind="line" width={60} />), '<span class="v3k v3k-skel v3k-skel-delay v3k-skel-line" style="inline-size:60%" aria-hidden="true" data-skeleton="line"></span>');
  assert.equal(render(<Skeleton kind="line" width={300} delay={false} />), '<span class="v3k v3k-skel v3k-skel-line" style="inline-size:100%" aria-hidden="true" data-skeleton="line"></span>');
  assert.equal(render(<Skeleton kind="block" height={120} delay={false} />), '<span class="v3k v3k-skel v3k-skel-block" style="block-size:120px" aria-hidden="true" data-skeleton="block"></span>');
  const rows = render(<Skeleton kind="rows" rows={3} columns={2} />);
  assert.equal((rows.match(/class="v3k-skel-row"/g) ?? []).length, 3);
  assert.equal((rows.match(/class="v3k-skel v3k-skel-line"/g) ?? []).length, 6);
  assert.doesNotMatch(rows, />[^<]+</, "no number, date or count while loading");
  assert.equal(render(<SkeletonRegion><Skeleton kind="line" /></SkeletonRegion>).startsWith('<div class="v3k" aria-busy="true">'), true);
});

test("§8 gallery admission: native company administrators only", () => {
  const staff = (role: string | null, customRole?: { assigned?: boolean }) => ({ kind: "staff" as const, role: role as "admin", customRole: customRole as never });
  assert.equal(kitGalleryAdmitted(staff("admin")), true);
  assert.equal(kitGalleryAdmitted(staff("admin", { assigned: false })), true);
  assert.equal(kitGalleryAdmitted(staff("admin", { assigned: true })), false);
  for (const role of ["manager", "accountant", "maintenance", null]) assert.equal(kitGalleryAdmitted(staff(role)), false, String(role));
  for (const kind of ["tenant", "owner"] as const) assert.equal(kitGalleryAdmitted({ kind, role: "admin" as const }), false, kind);
});

test("§6.2 toast: focus navigation keys are never 'the next action'; other keys are", () => {
  for (const key of ["Tab", "Shift", "Control", "Alt", "Meta", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]) assert.equal(isNavigationKey(key), true, key);
  for (const key of ["Enter", " ", "Escape", "x", "Backspace", "Delete"]) assert.equal(isNavigationKey(key), false, key);
});

test("§8 gallery labels: Chinese spec wording only, never mixed with code identifiers", () => {
  const strings = [kitGalleryCopy.title, ...Object.values(kitGalleryCopy.sections), ...Object.values(kitGalleryCopy.states)];
  for (const value of strings) assert.doesNotMatch(value, /[A-Za-z]/, value);
});
