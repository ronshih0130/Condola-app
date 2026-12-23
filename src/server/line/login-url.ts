import "server-only";
import { lineCardEnabled } from "./card-gate";
import { unifiedEntryAdmission } from "./entry";
import { buildLiffUrl, LIFF_ID } from "./liff-url";

/** Where 「用 LINE 登入」 on the sign-in page goes, or null when the page doesn't offer it. Fails closed: any flag, DB or
 * configuration error hides it and leaves Email login working. */
export async function loginLineUrl(): Promise<string | null> {
  try {
    if (!await lineCardEnabled()) return null;
    const liffId = (await unifiedEntryAdmission())?.channel?.liff_id;
    return liffId && LIFF_ID.test(liffId) ? buildLiffUrl({ liffId }) : null;
  } catch {
    return null;
  }
}
