"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { requireCurrentConsent } from "./consent-gate";
import { tx } from "./db";
import { isUuid } from "./repair-rules";
import { getSession } from "./session";

/** changed = the group isn't on this page any more, or another company or account was chosen in this browser. failed = nothing was saved. */
export type OwnerGroupOwnSaved = "ok" | "changed" | "failed";

/** 「停止回覆我的物件」 and its return. The same press twice ends the same way, so it is asked once more when the first answer was lost. */
export async function saveOwnerGroupOwn(input: { org: string; account: string; group: string; stop: boolean }): Promise<OwnerGroupOwnSaved> {
  await requireCurrentConsent();
  const session = await getSession();
  if (session.kind !== "owner" || session.environment !== "live") notFound();
  await guardEffectiveSession(session, null);
  if (input?.org !== session.orgId || input.account !== session.userId) return "changed";
  if (typeof input.group !== "string" || !isUuid(input.group) || typeof input.stop !== "boolean") return "failed";
  const run = () => tx(session.userId, async client => (await client.query<{ ok: boolean }>("SELECT app.owner_group_own_save($1,$2) AS ok", [input.group, input.stop])).rows[0].ok, session);
  const saved = await run().catch(run).catch(() => null);
  if (saved === null) return "failed";
  // The browser's Back must not bring the older state again.
  revalidatePath("/o/notifications");
  return saved ? "ok" : "changed";
}
