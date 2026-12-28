"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cookieName, STAFF_LINE_COOKIE } from "@/lib/cookie-names";
import { requireCurrentConsent } from "../consent-gate";
import { tx } from "../db";
import { getSession } from "../session";
import { beginStaffLine } from "./staff-connect";

const page = (result: string, panel = "line") => `/m/account?panel=${panel}&line=${result}`;

/** 「連結 LINE」: on to LINE's own sign-in page. */
export async function actionConnectStaffLine(): Promise<void> {
  await requireCurrentConsent();
  let to: string;
  try {
    const begun = await beginStaffLine(await getSession());
    if (begun) (await cookies()).set(cookieName(STAFF_LINE_COOKIE), begun.keep, { httpOnly: true, secure: true, sameSite: "lax", path: "/api/staff-line", maxAge: 600 });
    to = begun?.url ?? page("off");
  } catch { to = page("failed"); }
  redirect(to);
}

/** 「取消連結」: only the person's own, in the company they are working in. Always possible. */
export async function actionDisconnectStaffLine(): Promise<void> {
  await requireCurrentConsent();
  const session = await getSession();
  let result = "failed";
  if (session.kind === "staff" && session.environment === "live") {
    const run = () => tx(session.userId, client => client.query("SELECT app.staff_line_end($1)", [session.orgId]), session);
    result = await run().catch(run).then(() => "ended", () => "failed");
  }
  redirect(result === "failed" ? page(result, "line-end") : "/m/account?line=ended");
}
