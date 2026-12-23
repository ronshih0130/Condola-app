import { helperSheetCopy } from "@/i18n/lanes/line-helper";
import { LIFF_ID } from "../liff-url";
import { helperWindow } from "./config";

type Env = Record<string, string | undefined>;
/** The second LIFF app (size Tall, endpoint /liff/sheet). Not a secret. null = not set up, or no test is running. */
export function helperSheetLiffId(env: Env = process.env, now = new Date()): string | null {
  const id = env.HELPER_SHEET_LIFF_ID ?? "";
  return LIFF_ID.test(id) && helperWindow(env, now) ? id : null;
}
/** The page behind the sheet. Its query names the group and, for a card, the repair. */
export const HELPER_SHEET_PATH = "/t/repair/new";
export const SHEET_DONE_PATH = "/liff/sheet/done";
/** 「回到群組」 is only for LINE's own browser: elsewhere there is no window to close. */
export const inLine = (userAgent: string | null) => / Line\/\d/.test(userAgent ?? "");

/** 「回到群組」 (PLT-78-AC4). LINE closes a window only from a page at or below the LIFF app's address, so the button comes here. Names nobody, reads nothing. */
export function sheetDonePage(env: Env = process.env, now = new Date()): Response {
  const liffId = helperSheetLiffId(env, now), headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
  if (!liffId) return new Response(null, { status: 404, headers });
  const copy = helperSheetCopy["zh-TW"];
  const html = `<!doctype html><html lang="zh-TW"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/brand/v2/theme.css"><title>${copy.title}</title></head>`
    + `<body><main class="auth-wrap"><div class="card pad" role="status"><p>${copy.sent}</p><p>${copy.progress}</p></div></main><script src="/helper-sheet-done.js" type="module" data-liff="${liffId}" id="sheet-done"></script></body></html>`;
  return new Response(html, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8",
    // The same LINE addresses as /liff (entry.ts), for the same pinned SDK.
    "Content-Security-Policy": "default-src 'none'; script-src 'self' https://static.line-scdn.net/liff/edge/2/ https://static.line-scdn.net/lui/edge/versions/1.13.0/; style-src 'self'; img-src 'self'; connect-src 'self' https://api.line.me https://access.line.me https://liff.line.me https://liffsdk.line-scdn.net; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" } });
}
