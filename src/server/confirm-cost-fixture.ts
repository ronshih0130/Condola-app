import type { Session } from "./types";
import { confirmVendorCost, loadVendorDispatch } from "./vendor-repair";

/** Tests: 「核對費用」 pressed on a page opened just now. Somebody has to choose who pays; here it is 屋主 unless a test says otherwise. */
export async function confirmCost(session: Session, ticketId: string, jobId: string, payer = "owner", ownerPart = "") {
  const job = (await loadVendorDispatch(session, ticketId, "https://app.example.test"))?.job;
  await confirmVendorCost(session, ticketId, jobId, { payer, ownerPart, seenPayer: job?.savedPayer ?? "", seenCost: job?.savedCost ?? job?.reportedCost ?? "" });
}
