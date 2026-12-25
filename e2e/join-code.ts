import { expect, type Page } from "@playwright/test";
import { askForCode } from "../src/server/join-code-test-helper";
import { joinCodeCookie, joinCodeSlot, sealJoinCode, STAFF_SLOT } from "../src/server/join-code";
import { E2E_JOIN_SECRET } from "./join-secret";

/**
 * PLT-81: the second step of joining by Email. No mail leaves these runs, so the page has just said that it couldn't send
 * one. Here the server's own first step runs once more in the test, with a mail that stays here: the code is read from it,
 * the browser gets the cookie of that step, and the page is loaded again. The page and its server check the code as always.
 */
export async function enterJoinCode(page: Page, token: string, email: string, password: string, staffName?: string) {
  process.env.ESIGN_EMAIL_SECRET ||= E2E_JOIN_SECRET;
  const shown = await page.locator('input[name="shownTerms"]').first().inputValue();
  const { sent, hold, code } = await askForCode(token, { email, password, shown, name: staffName });
  if (!hold || !code) throw new Error(`no code: ${JSON.stringify(sent)}`);
  const slot = staffName === undefined ? joinCodeSlot(token) : STAFF_SLOT;
  await page.context().addCookies([{ url: new URL(page.url()).origin, name: joinCodeCookie(slot), httpOnly: true, value: sealJoinCode(slot, hold) }]);
  await page.reload();
  await expect(page.getByTestId("join-code-email")).toHaveText(email.toLowerCase());
  await page.getByTestId("join-code-input").fill(code);
  for (const input of await page.locator('input[type="password"]:visible').all()) await input.fill(password);
  await page.getByTestId("join-code-submit").click();
}
