import { guardEffectiveSession } from "./b017-custom-role-governance";
import { tenantVisitEnabledForOrg } from "./b088-visit";
import { canonicalSlots } from "./b088-visit-rules";
import { brandV3EnabledForOrg } from "./brand-v3";
import { createTicket } from "./domain";
import { FlowError } from "./errors";
import { helperTenantAudience, readHelperSheet } from "./helper-report";
import { helperGroupTestEnabledForOrg } from "./helper-urgent";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** The first line of the repair in every list; longer words are kept whole in the description. */
const TITLE_MAX = 80;

/** The page and 「送出報修」 have the same conditions. Reads the switches only. */
export async function helperSheetOpen(session: Session): Promise<boolean> {
  if (!helperTenantAudience(session)) return false;
  const { orgId } = await guardEffectiveSession(session, "tickets.update");
  return await helperGroupTestEnabledForOrg(orgId) && await brandV3EnabledForOrg(orgId) && await tenantVisitEnabledForOrg(orgId);
}

/**
 * 「送出報修」 on the sheet (PLT-78-AC4). The lease never comes from the page: it is read again from the group the link names, so a tenant
 * with two leases cannot report for the other one. A draft that was sent or closed meanwhile is refused by createTicket.
 */
export async function sendHelperSheet(session: Session, form: FormData): Promise<string> {
  if (!await helperSheetOpen(session)) throw new FlowError("errors.notFound");
  const text = (name: string) => { const value = form.get(name); return typeof value === "string" ? value.trim() : ""; };
  const sheet = await readHelperSheet(session, text("group"), text("card") || null);
  if (!sheet) throw new FlowError("errors.notFound");
  if (sheet.state === "sent" || sheet.state === "lost") throw new FlowError("errors.helperDraftChanged");
  // A phone's line breaks arrive as \r\n.
  const what = text("what").replace(/\r\n?/g, "\n").slice(0, 1000), slots = canonicalSlots(form.getAll("slots")), requestId = text("requestId");
  if (!what || !slots?.length) throw new FlowError("errors.required");
  if (!isUuid(requestId)) throw new FlowError("errors.notFound");
  const [first] = what.split("\n"), title = [...first].slice(0, TITLE_MAX).join("");
  const open = sheet.state === "open" ? sheet : null;
  return createTicket(session, {
    leaseId: sheet.leaseId, category: "other", priority: "normal", title, description: title === what ? "" : what,
    ...(open ? { helperDraft: open.draftId } : {}), ...(open?.category && what.includes(open.category) ? { repairCategory: open.category } : {}),
  }, { choice: "home", slots, requestId });
}
