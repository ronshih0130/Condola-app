import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PropertiesListV4 } from "../components/v4/properties-list";
import type { ListData, ListRow } from "./mgt175-lists";

(globalThis as { React?: typeof React }).React = React;
type Ready = Extract<ListData, { state: "ready" }>;
const row = (id: string, extra: Partial<ListRow> = {}): ListRow => ({ id, name: `物件${id}`, place: `示範路 ${id} 號`, owner: null, occupied: 1, rooms: 2, turn: "rest", status: "occupied", ...extra });
const ready = (rows: ListRow[], extra: Partial<Ready> = {}): Ready => ({ state: "ready", rows, accountant: false, phone: true, money: true, manage: true, clickable: true, month: "2026-12", canConfirm: true, ...extra });
const html = (data: ListData, params = {}, extra: { canCreate?: boolean; emptyAction?: string | null } = {}) =>
  renderToStaticMarkup(<PropertiesListV4 data={data} locale="zh-TW" params={params} canCreate={extra.canCreate ?? true} emptyAction={extra.emptyAction ?? null} />).replaceAll("<!-- -->", "");
const rows = (out: string) => (out.match(/data-testid="mgt175-row"/g) ?? []).length;

test("a row: name, address, rooms let, the status in words with its colour, the owner, and one link", () => {
  const out = html(ready([row("1", { turn: "waiting", status: "overdue", owner: "示範屋主" }), row("2")]));
  assert.match(out, /<h1 class="b4-h1">物件<\/h1><a[^>]*class="b4-btn"[^>]*href="\/m\/properties\/new"|<h1 class="b4-h1">物件<\/h1><a[^>]*href="\/m\/properties\/new"[^>]*class="b4-btn"/);
  assert.match(out, /共 2 個物件，出租 2／4 間。/);
  assert.match(out, /href="\/m\/properties\/1"/);
  assert.match(out, /出租 1／2 間/);
  assert.match(out, /b4-st danger"[^>]*>逾期未繳</);
  assert.match(out, /屋主 示範屋主/);
  assert.doesNotMatch(out, /v3-wide-status|b4-btn pri/, "no pill, and no solid button on a list");
});

test("search and tabs filter as today and keep each other", () => {
  const data = ready([row("1", { turn: "mine", status: "vacant" }), row("2", { turn: "waiting", status: "overdue" }), row("3")]);
  const mine = html(data, { tab: "mine" });
  assert.equal(rows(mine), 1);
  assert.match(mine, /href="\/m\/properties\?tab=mine" aria-current="page"|aria-current="page"[^>]*href="\/m\/properties\?tab=mine"/);
  const found = html(data, { q: "示範路 2", tab: "all" });
  assert.equal(rows(found), 1);
  assert.match(found, /value="示範路 2"/);
  assert.match(found, /清除搜尋/);
  assert.match(html(ready([row("1")]), { tab: "mine" }), /此分頁目前沒有項目。/);
});

test("50 a page; a page past the end shows the last one", () => {
  const data = ready(Array.from({ length: 51 }, (_, i) => row(String(i + 1))));
  assert.equal(rows(html(data)), 50);
  assert.match(html(data), /page=2/);
  assert.equal(rows(html(data, { page: "9" })), 1);
});

test("nothing yet, nothing found, read failure, no permission", () => {
  const none = html(ready([]), {}, { emptyAction: "/m/properties/new" });
  assert.equal((none.match(/b4-btn/g) ?? []).length, 1, "one way forward");
  assert.match(none, /b4-btn pri/);
  assert.doesNotMatch(html(ready([])), /b4-btn/, "no button for someone who may not create");
  const lost = html(ready([row("1")]), { q: "zzz" });
  assert.equal(rows(lost), 0);
  assert.match(lost, /找不到符合的結果/);
  const failed = html({ state: "unavailable" }, { q: "x", tab: "mine" });
  assert.match(failed, /role="alert"/);
  assert.match(failed, /q=x&amp;tab=mine/, "retry keeps the search");
  const denied = html({ state: "forbidden" });
  assert.doesNotMatch(denied, /<form|b4-btn/);
});

test("no link for a role that cannot open a property, and no create button without the permission", () => {
  const out = html(ready([row("1")], { clickable: false }), {}, { canCreate: false });
  assert.doesNotMatch(out, /href="\/m\/properties\/(1|new)"/);
});

test("the page asks for the switch after the read, and falls through to 3.0", () => {
  const source = readFileSync("src/components/v3/m/properties/list-page.tsx", "utf8");
  const read = source.indexOf("await readMgt175List"), v4 = source.indexOf("if (await pageBrandV4(session.orgId)) return <PropertiesListV4"), v3 = source.indexOf("return <PropertiesListView");
  assert.ok(read > 0 && read < v4 && v4 < v3);
});
