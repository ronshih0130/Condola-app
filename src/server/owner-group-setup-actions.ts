"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { pageBrandV4 } from "./brand-v4";
import { requireCurrentConsent } from "./consent-gate";
import { tx } from "./db";
import { START_TOKEN, startTokenHash } from "./line/group-link";
import { mayOwnerGroups } from "./owner-group-setup";
import { isUuid } from "./repair-rules";
import { getSession } from "./session";

/** changed = it isn't as the page shows it any more: the link was used or ran out, or another company was chosen in this browser. failed = nothing was saved. */
export type OwnerGroupResult = "ok" | "changed" | "failed";

/** Whoever may not see the page may press nothing on it either. */
async function staff() {
  const session = await guardEffectiveSession(await getSession(), null);
  if (!mayOwnerGroups(session) || !await pageBrandV4(session.orgId)) notFound();
  return session;
}

/** 「啟用」. Asked twice at most: when the first answer was lost after the save, the second one finds the group started. */
export async function startOwnerGroup(input: { org: string; token: string }): Promise<OwnerGroupResult> {
  await requireCurrentConsent();
  const session = await staff();
  if (input?.org !== session.orgId || typeof input.token !== "string" || !START_TOKEN.test(input.token)) return "changed";
  const run = () => tx(session.userId, async client => (await client.query<{ said: string }>("SELECT app.owner_group_start($1,$2) AS said", [session.orgId, startTokenHash(input.token)])).rows[0].said, session);
  const said = await run().catch(run).catch(() => "failed");
  if (said === "failed") return "failed";
  revalidatePath("/m/owner-groups");
  return said === "ok" ? "ok" : "changed";
}

/** 「停止使用」. A group that isn't in this company's list any more is stopped, whoever did it. Its page may be gone too, so the browser goes on by itself. */
export async function stopOwnerGroup(input: { org: string; group: string }): Promise<OwnerGroupResult> {
  await requireCurrentConsent();
  const session = await staff();
  if (input?.org !== session.orgId) return "changed";
  if (typeof input.group !== "string" || !isUuid(input.group)) return "failed";
  const run = () => tx(session.userId, async client => (await client.query<{ said: string }>("SELECT app.owner_group_end($1,$2) AS said", [session.orgId, input.group])).rows[0].said, session);
  const said = await run().catch(run).catch(() => "failed");
  return said === "ok" || said === "missing" ? "ok" : "failed";
}
