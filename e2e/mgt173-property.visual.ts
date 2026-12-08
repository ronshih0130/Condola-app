import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { ACCOUNTS, signIn } from "./session";

// Claude runner only — Round 41 / MGT-173-AC1–8 visual evidence.
// Fresh migrated + seeded disposable DB; run mgt173-visual-fixtures.ts with
// DATABASE_URL, CONDOLA_RLS_DISPOSABLE=YES and MGT173_FIXTURES (0600 manifest).
// Export manifest: MGT173_PROPERTY_ID, MGT173_ALLOK_PROPERTY_ID,
// MGT173_NEW_PROPERTY_ID, MGT173_OVERDUE_LEASE_ID (UUIDs); it also records room UUIDs.
// Start credential-free next dev on loopback, brand_v3 + room_invite_v1 ON
// (fixtures also enable b135b_custodian_settings for 金流設定).
// MGT173_LOCAL_ORIGIN defaults to http://127.0.0.1:43163.
// Run Playwright with e2e/mgt173-property-playwright.config.ts.
// Read-only page visits and disclosure clicks; never send invites or archive.

function fixture(key: string) {
  const id = process.env[key];
  if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error(`Set ${key} to the disposable fixture UUID`);
  }
  return id;
}

// Same WebKit-safe retry as MGT-172; apply it to the accountant login too.
async function signInRole(page: Page, email: string) {
  try { await signIn(page, email); }
  catch (error) {
    if (!String(error).includes("interrupted by another navigation")) throw error;
    await page.waitForLoadState("load");
    await page.goto("/api/env?set=live&next=/m");
  }
}
async function signInAdmin(page: Page) {
  await signInRole(page, ACCOUNTS.admin);
}

async function openProperty(page: Page, width: number, key: string, accountant = false) {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
  if (accountant) await signInRole(page, ACCOUNTS.accountant);
  else await signInAdmin(page);
  await page.goto(`/m/properties/${encodeURIComponent(fixture(key))}`);
  const property = page.getByTestId("v3-property");
  const head = property.locator(".v3-property-overview-head");
  const rows = property.getByTestId("mgt172-room-rows");
  await expect(head).toBeVisible();
  await expect(rows).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return { property, head, rows };
}

async function capture(page: Page, info: TestInfo, state: string, width: number) {
  await page.screenshot({ path: info.outputPath(`${state}-${width}.png`), fullPage: true, animations: "disabled" });
}

function moreTrigger(head: Locator) {
  return head.locator(".v3-property-more > summary");
}

async function checkMorePosition(head: Locator) {
  const more = moreTrigger(head);
  await expect(more).toHaveText("更多");
  await expect(more).toBeVisible();
  await expect(more).not.toHaveClass(/\bpri\b/);
  const headerBox = await head.boundingBox();
  const titleBox = await head.locator("h1").boundingBox();
  const moreBox = await more.boundingBox();
  if (!headerBox || !titleBox || !moreBox) throw new Error("Property header geometry unavailable");
  // Right edge near header inset, on the title row rather than below the summary.
  expect(moreBox.x + moreBox.width).toBeLessThanOrEqual(headerBox.x + headerBox.width + 1);
  expect(headerBox.x + headerBox.width - moreBox.x - moreBox.width).toBeLessThanOrEqual(32);
  expect(moreBox.x).toBeGreaterThanOrEqual(headerBox.x + headerBox.width / 2);
  expect(Math.abs(moreBox.y - titleBox.y)).toBeLessThanOrEqual(8);
}

async function checkCommon(page: Page, property: Locator, width: number) {
  await expect(property.getByText("一次邀請全部房間", { exact: true })).toHaveCount(0);
  await expect(property.getByText("+ 新增租約", { exact: true })).toHaveCount(0);
  for (const label of ["物件資料", "屋主", "地址", "出租方式", "分房出租", "物件設定", "金流設定"]) {
    await expect(property.getByText(label, { exact: true }).first()).toBeVisible();
  }
  const cards=property.locator(".v3-property-overview-card");
  const headings=await cards.locator("h2").allTextContents();
  const expected=headings.length===3?["待補資料","物件資料","物件設定"]:["物件資料","物件設定"];
  expect(headings.map(h=>h.replace(/\s+\d+|修改/g,"").trim())).toEqual(expected);
  const boxes=await Promise.all((await cards.all()).map(card=>card.boundingBox()));
  expect(boxes.every(Boolean)).toBe(true);
  for(let i=1;i<boxes.length;i++){
    const a=boxes[i-1]!, b=boxes[i]!;
    if(width===390){expect(b.y).toBeGreaterThanOrEqual(a.y+a.height-1);expect(Math.abs(b.x-a.x)).toBeLessThanOrEqual(1);}
    else {expect(Math.abs(b.y-a.y)).toBeLessThanOrEqual(1);expect(b.x).toBeGreaterThanOrEqual(a.x+a.width-1);}
  }
  const head=property.locator(".v3-property-overview-head");
  const title=await head.locator("h1").boundingBox(), address=await head.locator(".v3-property-address").boundingBox(), summary=await head.locator(".v3-property-summary").boundingBox();
  expect(title && address && summary).toBeTruthy();
  expect(address!.y).toBeGreaterThanOrEqual(title!.y+title!.height-1);
  expect(summary!.y).toBeGreaterThanOrEqual(address!.y+address!.height-1);
  await expect(head.locator(".btn.pri")).toHaveCount(0);
  if (width === 390) {
    for(const count of await head.locator(".v3-property-rent-count").all()){
      expect(await count.evaluate(el=>{const r=document.createRange();r.selectNodeContents(el);return getComputedStyle(el).whiteSpace==="nowrap" && r.getClientRects().length===1;})).toBe(true);
    }
    const fits = await page.evaluate(() => !!document.scrollingElement && document.scrollingElement.scrollWidth <= innerWidth);
    expect(fits, "390px property page must not overflow horizontally").toBe(true);
  }
}

function currentMonth() {
  return new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Taipei", month: "numeric" }).format(new Date());
}

// The remaining four copy-card urgency variants (reported, failed invite,
// joined, renewal) are lower-priority/not present in these approved frames.
// Assert the exact visible winner, not text manufactured by the test.
async function checkMixed(head: Locator, rows: Locator, property: Locator) {
  const month = currentMonth();
  await expect(head.locator(".v3-property-summary")).toHaveText(
    `出租 3／7 間。${month} 月租金：已繳 1 間，已回報・待確認 1 間，逾期未繳 1 間。`,
  );
  const urgent = head.locator(".v3-property-urgent");
  await expect(urgent).toHaveCount(1);
  await expect(urgent).toHaveText(`3G 的 ${month} 月租金逾期未繳。`);
  await expect(urgent).toHaveAttribute("data-tone", "danger");
  await expect(urgent.getByRole("link", { name: "3G", exact: true })).toHaveAttribute("href", `/m/leases/${fixture("MGT173_OVERDUE_LEASE_ID")}`);
  await expect(rows.getByTestId("mgt172-room-status")).toHaveText([
    "待出租", "已邀請・尚未加入", "已加入・尚未建立租約", "待簽署", "出租中", "出租中", "出租中",
  ]);
  await expect(rows.getByTestId("mgt172-room-rent-status")).toHaveText([
    "—", "—", "—", "—", "已繳", "已回報・待確認", "逾期未繳",
  ]);
  const missing = property.locator("#property-missing");
  await expect(missing).toBeVisible();
  await expect(missing.locator("h2")).toHaveText("待補資料 1");
  await expect(missing.getByRole("link", { name: "金流設定", exact: true })).toBeVisible();
}

for (const width of [390, 1280]) {
  test(`R41-PROP (prop-0) mixed at ${width}`, async ({ page }, info) => {
    const { property, head, rows } = await openProperty(page, width, "MGT173_PROPERTY_ID");
    await capture(page, info, "prop-0", width);
    await checkMorePosition(head);
    await checkCommon(page, property, width);
    await checkMixed(head, rows, property);
    await expect(rows.locator(".v3-property-group")).toHaveCount(0);
    await expect(property.getByTestId("edit-property")).toHaveText("修改");
    await expect(property.getByTestId("meter-serial")).toBeVisible();
    await expect(property.locator('input[type="checkbox"][name="canView"]')).toBeVisible();
  });

  test(`R41-PROP-ALLOK (prop-1) two 戶 at ${width}`, async ({ page }, info) => {
    const { property, head, rows } = await openProperty(page, width, "MGT173_ALLOK_PROPERTY_ID");
    await capture(page, info, "prop-1", width);
    await checkMorePosition(head);
    await checkCommon(page, property, width);
    await expect(head.locator(".v3-property-summary")).toHaveText(
      `出租 5／5 間。${currentMonth()} 月租金：已繳 3 間，未到期 2 間。`,
    );
    await expect(head.locator(".v3-property-urgent")).toHaveCount(0);
    await expect(property.locator("#property-missing")).toHaveCount(0);
    await expect(property.getByText("待補資料", { exact: true })).toHaveCount(0);
    await expect(rows.getByTestId("mgt172-room-status")).toHaveText(Array(5).fill("出租中"));
    await expect(rows.getByTestId("mgt172-room-rent-status")).toHaveText(["已繳", "已繳", "未到期", "已繳", "未到期"]);
    const groupsAndLabels = rows.locator(".v3-property-group, [data-testid='mgt172-room-label']");
    await expect(groupsAndLabels).toHaveText(["3 樓", "3A", "3B", "3C", "5 樓", "5A", "5B"]);
    for (const group of await rows.locator(".v3-property-group").all()) await expect(group).toBeVisible();
  });

  test(`R41-PROP-NEW (prop-2) at ${width}`, async ({ page }, info) => {
    const { property, head, rows } = await openProperty(page, width, "MGT173_NEW_PROPERTY_ID");
    await capture(page, info, "prop-2", width);
    await checkMorePosition(head);
    await checkCommon(page, property, width);
    await expect(head.locator(".v3-property-summary")).toHaveText("出租 0／3 間。");
    const urgent = head.locator(".v3-property-urgent");
    // Schema currently requires room type, so this fixture has two missing
    // items (owner and money) instead of the illustrative mockup's three.
    await expect(urgent).toHaveText("還有 2 件待補資料。");
    await expect(urgent).toHaveAttribute("data-tone", "warn");
    await expect(urgent.getByRole("link")).toHaveAttribute("href", "#property-missing");
    const missing = property.locator("#property-missing");
    await expect(missing).toBeVisible();
    await expect(missing.locator("h2")).toHaveText("待補資料 2");
    await expect(missing.getByRole("link")).toHaveText(["補屋主", "金流設定"]);
    await expect(rows.getByTestId("mgt172-room-status")).toHaveText(Array(3).fill("待出租"));
    await expect(rows.getByTestId("mgt172-lease-create")).toHaveCount(3);
    await expect(rows.getByTestId("mgt172-room-invite-open")).toHaveCount(3);
  });

  test(`R41-PROP-MORE (prop-3) at ${width}`, async ({ page }, info) => {
    const { property, head, rows } = await openProperty(page, width, "MGT173_PROPERTY_ID");
    await moreTrigger(head).click();
    const menu = head.locator(".v3-property-menu");
    await expect(menu).toBeVisible();
    await capture(page, info, "prop-3", width);
    await checkMorePosition(head);
    await checkCommon(page, property, width);
    await checkMixed(head, rows, property);
    await expect(menu.getByRole("button", { name: "封存", exact: true })).toBeVisible();
    await expect(menu.getByText("看紀錄", { exact: true })).toBeVisible();
    await expect(menu.getByRole("link", { name: "修繕紀錄", exact: true })).toBeVisible();
    await menu.getByText("看紀錄", { exact: true }).click();
    await expect(menu.locator(".v3-property-history")).toHaveAttribute("open","");
    await expect(menu.getByTestId("audit-history")).toBeVisible();
  });

  test(`R41-PROP-MORE accountant at ${width}`, async ({ page }, info) => {
    const { property, head } = await openProperty(page, width, "MGT173_PROPERTY_ID", true);
    const more = moreTrigger(head);
    // Spec-Change: MGT-173 AC7 — fixture has repairs; native accountants
    // can read the legacy tickets list, but cannot update tickets or view audit.
    await expect(more).toBeVisible();
    await more.click();
    await expect(head.locator(".v3-property-menu").getByRole("link",{name:"修繕紀錄"})).toHaveAttribute("href",`/m/tickets?property=${fixture("MGT173_PROPERTY_ID")}`);
    await expect(head.getByText("看紀錄",{exact:true})).toHaveCount(0);
    await checkMorePosition(head);
    await capture(page, info, "prop-3-accountant", width);
    await checkCommon(page, property, width);
    await expect(head.getByText("封存", { exact: true })).toHaveCount(0);
    await expect(property.getByTestId("edit-property")).toHaveCount(0);
    await expect(property.getByTestId("mgt172-lease-create")).toHaveCount(0);
    await expect(property.getByTestId("mgt172-room-invite-open")).toHaveCount(0);
    await expect(head.locator(".v3-property-menu").getByRole("link")).toHaveCount(1);
    await head.locator(".v3-property-menu").getByRole("link",{name:"修繕紀錄"}).click();
    await expect(page.getByTestId("repair-property-filter")).toBeVisible();
    await expect(page.getByTestId("repair-filter-property")).toHaveValue(fixture("MGT173_PROPERTY_ID"));
  });
}
