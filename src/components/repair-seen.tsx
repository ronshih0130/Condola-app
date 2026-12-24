import { RepairSeenFields } from "@/components/repair-seen-fields";
import { minorToInput } from "@/server/repair-rules";

type Shown = {
  status: string; vendor_name?: string | null; estimated_cost: string | null; final_cost: string | null;
  cost_bearer: string; scheduled_on: string | null; completed_on: string | null;
};
/** What 「修繕紀錄」 shows. `booked`: cost and payer are text there. `vendor`: the vendor's name is a field, as in 2.0. */
const shown = (ticket: Shown, booked: boolean, vendor: boolean): Record<string, string> => ({
  seenStatus: ticket.status, seenEstimated: minorToInput(ticket.estimated_cost), seenScheduledOn: ticket.scheduled_on ?? "", seenCompletedOn: ticket.completed_on ?? "",
  ...booked ? {} : { seenFinalCost: minorToInput(ticket.final_cost), seenCostBearer: ticket.cost_bearer },
  ...vendor ? { seenVendorName: ticket.vendor_name ?? "" } : {},
});

/** Sent along with a save, which keeps newer changes in every field that staff left alone. The form around it has autoComplete="off":
 * otherwise a browser that goes back to the page puts the old values into the fields, beside new ones here. */
export function RepairSeen({ ticket, booked, vendor = false }: { ticket: Shown; booked: boolean; vendor?: boolean }) {
  return <RepairSeenFields shown={shown(ticket, booked, vendor)} />;
}
