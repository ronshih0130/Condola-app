import { guardEffectiveSession } from "./b017-custom-role-governance";
import { tenantVisitEnabledForOrg } from "./b088-visit";
import { canonicalSlots } from "./b088-visit-rules";
import { brandV3EnabledForOrg } from "./brand-v3";
import { createTicket } from "./domain";
import { FlowError } from "./errors";
import { helperTenantAudience, readHelperSheet, readHelperSheetTicket } from "./helper-report";
import { helperGroupTestEnabledForOrg } from "./helper-group-flag";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** The first line of the repair in every list; longer words are kept whole in the description. */
const TITLE_MAX = 80;

/** The page and 「送出報修」 both ask this first. Reads the switches only. */
export async function helperSheetOpen(session: Session): Promise<boolean> {
  if (!helperTenantAudience(session)) return false;
  const { orgId } = await guardEffectiveSession(session, "tickets.update");
  return await helperGroupTestEnabledForOrg(orgId) && await brandV3EnabledForOrg(orgId) && await tenantVisitEnabledForOrg(orgId);
}

/**
 * 「送出報修」 on the sheet (PLT-78-AC4). The lease never comes from the page: it is read again from the group the link names, so a tenant
 * with two leases cannot report for the other one. A draft that was sent or closed meanwhile is refused by createTicket.
 * One request makes one repair: when its answer was lost, or two arrive together, every one of them gets that same repair back.
 */
export async function sendHelperSheet(session: Session, form: FormData): Promise<string> {
  const text = (name: string) => { const value = form.get(name); return typeof value === "string" ? value.trim() : ""; };
  const group = text("group"), requestId = text("requestId");
  if (!isUuid(group) || !isUuid(requestId)) throw new FlowError("errors.notFound");
  const made = () => readHelperSheetTicket(session, group, requestId), earlier = await made();
  if (earlier) return earlier;
  const sheet = await readHelperSheet(session, group, text("card") || null);
  if (!sheet) throw new FlowError("errors.notFound");
  if (sheet.state === "sent" || sheet.state === "lost") throw new FlowError("errors.helperDraftChanged");
  // A phone's line breaks arrive as \r\n.
  const what = text("what").replace(/\r\n?/g, "\n").slice(0, 1000), slots = canonicalSlots(form.getAll("slots"));
  if (!what || !slots?.length) throw new FlowError("errors.required");
  const [first] = what.split("\n"), title = [...first].slice(0, TITLE_MAX).join("");
  const open = sheet.state === "open" ? sheet : null;
  try {
    return await createTicket(session, {
      leaseId: sheet.leaseId, category: "other", priority: "normal", title, description: title === what ? "" : what,
      ...(open ? { helperDraft: open.draftId } : {}), ...(open?.category && what.includes(open.category) ? { repairCategory: open.category } : {}),
    }, { choice: "home", slots, requestId });
  } catch (error) {
    const twin = await made().catch(() => null); if (twin) return twin;
    throw error;
  }
}
