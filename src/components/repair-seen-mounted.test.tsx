import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { launchMountedBrowser } from "@/server/mounted-browser";

// The repair form while its page stays open and the repair changes, in a local headless browser with the real components.
const source = `
  import React, { startTransition } from "react";
  import { createRoot } from "react-dom/client";
  import { RepairSeen } from "./src/components/repair-seen";
  import { RepairPostExpense } from "./src/components/repair-post-expense";
  const root = createRoot(document.getElementById("root"));
  let ticket = { status: "open", estimated_cost: null, final_cost: null, cost_bearer: "undecided", scheduled_on: null, completed_on: null };
  const draw = () => root.render(<form action={async form => { window.sent = Object.fromEntries(form); await window.answer?.(); }}>
    <RepairSeen ticket={ticket} booked={false} />
    <select name="status" defaultValue={ticket.status}>{["open", "assigned", "on_hold", "closed"].map(value => <option key={value}>{value}</option>)}</select>
    <input name="estimated" defaultValue={ticket.estimated_cost ? ticket.estimated_cost / 100 : ""} />
    <input name="finalCost" defaultValue={ticket.final_cost ? ticket.final_cost / 100 : ""} />
    <select name="costBearer" defaultValue={ticket.cost_bearer}><option>undecided</option><option>owner</option></select>
    <input type="date" name="scheduledOn" defaultValue={ticket.scheduled_on ?? ""} /><input type="date" name="completedOn" defaultValue={ticket.completed_on ?? ""} />
    <textarea name="note" defaultValue="" />
    <RepairPostExpense label="a" hint="b" currency="TWD" locale="zh-TW" waitingCost={0} />
    <button>save</button></form>);
  window.change = more => { ticket = { ...ticket, ...more }; startTransition(draw); };
  window.change({});
`;

test("a repair that changes while its form is open: untouched fields follow, typed ones stay beside what the page showed, and nothing old is sent back", { timeout: 120000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` } });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>' }));
  await page.goto("http://127.0.0.1/m/tickets/x");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const field = (name: string) => page.locator(`[name=${name}]`), save = page.getByRole("button");
  type Page = { change(more: object): void; sent?: Record<string, string>; answer?: () => void };
  const change = (more: object) => page.evaluate(value => (window as unknown as Page).change(value), more);
  /** Presses save; `answer` is how the page comes back. */
  const sends = async (answer: object) => {
    await page.evaluate(value => { const w = window as unknown as Page; w.sent = undefined; w.answer = () => w.change(value); }, answer);
    await save.click();
    await expect.poll(() => page.evaluate(() => Boolean((window as unknown as Page).sent))).toBe(true);
    await expect(field("note")).toHaveValue("");
    return page.evaluate(() => (window as unknown as Page).sent!);
  };

  // 派工 on the same page, with an estimate and a note typed before.
  await field("estimated").fill("900");
  await field("note").fill("Synthetic note");
  await change({ status: "assigned" });
  await expect(field("status")).toHaveValue("assigned");
  await expect(field("estimated")).toHaveValue("900");
  await expect(field("note")).toHaveValue("Synthetic note");
  const first = await sends({ estimated_cost: 90000 });
  assert.deepEqual([first.status, first.seenStatus, first.estimated, first.seenEstimated, first.note], ["assigned", "assigned", "900", "", "Synthetic note"]);
  // After the save the form stands at what is stored, not at what it started with.
  await expect(field("status")).toHaveValue("assigned");
  await expect(field("estimated")).toHaveValue("900");
  await expect(field("seenEstimated")).toHaveValue("900");

  // Somebody else changes what staff are changing here: both values go to the server, which refuses.
  await field("status").selectOption("on_hold");
  await field("estimated").fill("950");
  await change({ status: "closed", estimated_cost: 80000, completed_on: "2026-12-20" });
  await expect(field("completedOn")).toHaveValue("2026-12-20");
  const both = await sends({ completed_on: "2026-12-21" });
  assert.deepEqual([both.status, both.seenStatus, both.estimated, both.seenEstimated, both.seenCompletedOn], ["on_hold", "assigned", "950", "900", "2026-12-20"]);
  // The page then shows the newer state in every field.
  for (const [name, value] of [["status", "closed"], ["seenStatus", "closed"], ["estimated", "800"], ["seenEstimated", "800"], ["completedOn", "2026-12-21"]]) await expect(field(name)).toHaveValue(value);

  // A ticked 「記入支出草稿」 stays with the amount and the payer that stood there when it was ticked.
  await change({ final_cost: 350000, cost_bearer: "owner" });
  await expect(field("costBearer")).toHaveValue("owner");
  await field("postExpense").check();
  await change({ final_cost: 500000 });
  const expense = await sends({});
  assert.deepEqual([expense.postExpense, expense.finalCost, expense.seenFinalCost, expense.costBearer, expense.seenCostBearer], ["on", "3500", "3500", "owner", "owner"]);
  await expect(field("finalCost")).toHaveValue("5000");
  await expect(field("seenFinalCost")).toHaveValue("5000");

  // Changed and changed back while staff had chosen something else: a refused save goes back to what is stored.
  await change({ status: "assigned" });
  await field("status").selectOption("on_hold");
  await change({ status: "closed" });
  await change({ status: "assigned" });
  const back = await sends({});
  assert.deepEqual([back.status, back.seenStatus], ["on_hold", "assigned"]);
  await expect(field("status")).toHaveValue("assigned");
  // The answer to a save brings a third status at the same moment.
  await field("status").selectOption("on_hold");
  await change({ status: "closed" });
  await sends({ status: "open" });
  for (const name of ["status", "seenStatus"]) await expect(field(name)).toHaveValue("open");
});
