import React from "react";
import { billsNotice } from "../../../../server/b169-bills";
import { logServerError } from "../../../../server/errors";
import { readLeasesWithoutBill } from "../../../../server/leases-without-bill";
import type { Session } from "../../../../server/types";
import { MissingBills } from "../today/today";

/** MGT-233-AC6: on the money page's current month, how many leases have their bill and how many have none, or that the month
 * has none yet. The page streams it, so the list never waits, and asks for it only with billing_previews. Without the
 * sentence, what stands there otherwise (`instead`) stays. */
export async function MonthNote({ session, month, anyBill, instead = null, link, read = readLeasesWithoutBill }: {
  session: Session; month: string; anyBill: boolean; instead?: React.ReactNode; link?: string; read?: typeof readLeasesWithoutBill;
}) {
  const counts = await read(session, month).catch(error => { logServerError("leases_without_bill", error); return undefined; });
  const notice = await billsNotice(session, counts, anyBill, async () => true);
  return notice ? <MissingBills month={Number(month.slice(5))} notice={notice} locale={session.locale} link={link} /> : <>{instead}</>;
}
