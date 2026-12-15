import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantPayV3 } from "../components/v3/tenant/pay";
import { brandRoot } from "../lib/brand-root";
import { tenantPayState } from "./b090-tenant-pay-rules";
import { launchMountedBrowser } from "./mounted-browser";

// TEN-52 / TEN-53-AC8: the waiting paragraph is the card, above the separate bill card.
function payPage(editEnabled: boolean) {
  const pendingMinor = 1_500_000;
  const pay = tenantPayState(
    { state: "due", overdue: false, balanceMinor: 1_850_000, paidMinor: 0, currency: "TWD" },
    { pendingMinor, nextDue: { month: "2026-11", dueOn: "2026-11-05" }, overdue: null, paidMonth: null }, true,
  );
  return renderToStaticMarkup(createElement(TenantPayV3, {
    locale: "zh-TW", place: "測試物件", brand: "租多啦", company: "測試物業管理服務中心".repeat(6),
    view: {
      state: "ready", pay, currency: "TWD", today: "2026-11-02", lastLast5: null, account: null, redo: null,
      history: [], olderMonths: false, editEnabled,
      ownPending: [{ id: "own", amountMinor: pendingMinor, currency: "TWD", paidOn: "2026-11-02", last5: null, reference: null }],
    },
  }));
}

function cssStack() {
  const files = ["src/app/tokens.css", "src/app/globals.css",
    ...brandRoot({ v2: true, v3: true }).stylesheets.map(href => `public${href}`), "public/brand/v3/tenant.css"];
  return files.map(file => readFileSync(file, "utf8")).join("\n")
    .replace('@import url("./data-tokens.css");', readFileSync("public/brand/v3/data-tokens.css", "utf8"))
    .replace(/@import[^;]+;|@config[^;]+;|@tailwind[^;]+;/g, "");
}

function shell(content: string, css: string) {
  return `<!doctype html><html lang="zh-Hant-TW" data-brand="v2" data-brand-v3="1">
    <head><style>${css}</style></head><body><div data-v3-shell="" class="v3-shell v3-owner-shell">
      <header class="appbar navy"><div class="wm">租多啦</div><div class="cap">測試</div></header>
      <aside class="sidebar"></aside>
      <div class="main shell-content"><div class="deskbar">繳款</div>${content}</div>
      <nav class="tabbar"></nav>
    </div></body></html>`;
}

function measureWaitingRow() {
  const row = document.querySelector(".t-pay-wait")!;
  const card = row.getBoundingClientRect();
  const message = row.querySelector(".v3-wait + span")!;
  const text = message.getBoundingClientRect();
  const actions = row.querySelector(".t-pay-actions");
  const links = Array.from(row.querySelectorAll(".t-pay-actions a"), link => {
    const { left, top, right, bottom, width, height } = link.getBoundingClientRect();
    const hit = document.elementFromPoint(left + width / 2, top + height / 2);
    return {
      label: link.textContent, left, top, width, height, hit: link.contains(hit),
      inCard: left >= card.left && top >= card.top && right <= card.right && bottom <= card.bottom,
      inViewport: left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight,
    };
  });
  return {
    links, actionsWidth: actions?.getBoundingClientRect().width ?? null,
    textWidth: text.width, besideClock: row.querySelector(".v3-wait")!.getBoundingClientRect().right <= text.left,
    rowOverflow: row.scrollWidth - row.clientWidth, textOverflow: message.scrollWidth - message.clientWidth,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}

test("TEN-53-AC8 report actions stay tappable", async t => {
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  const css = cssStack();
  for (const editEnabled of [false, true]) {
    const html = shell(payPage(editEnabled), css);
    for (const [width, height] of [[320, 640], [390, 844], [1280, 900]]) {
      await page.setViewportSize({ width, height });
      await page.setContent(html);
      const layout = await page.evaluate(measureWaitingRow);
      const detail = `${width}×${height} editEnabled=${editEnabled} ${JSON.stringify(layout)}`;
      assert.ok(layout.textWidth > 0 && layout.besideClock, detail);
      assert.equal(layout.textOverflow, 0, detail);
      if (editEnabled) {
        assert.deepEqual(layout.links.map(link => link.label), ["修改", "撤回"], detail);
        assert.ok(layout.actionsWidth && layout.actionsWidth > 0, `TEN-53-AC8 collapsed report actions at ${detail}`);
        for (const link of layout.links) {
          assert.ok(link.width >= 44 && link.height >= 44, detail);
          assert.ok(link.inCard && link.inViewport && link.hit, detail);
        }
      } else {
        assert.equal(layout.actionsWidth, null, detail);
      }
      assert.equal(layout.rowOverflow, 0, detail);
      assert.equal(layout.pageOverflow, 0, detail);
    }
  }
});
