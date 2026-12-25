import type { Client } from "pg";
import { guardEffectiveSession, withEffectiveAuthority } from "../b017-custom-role-governance";
import { brandV3EnabledForOrg } from "../brand-v3";
import { svc } from "../db";
import { FlowError } from "../errors";
import { can } from "../perms";
import { HOLD_LIMIT } from "../person-lock";
import { isUuid } from "../repair-rules";
import { assertStaff, type Session } from "../types";
import { displayVendorPhone } from "../vendor-repair-rules";

/** VEN-33-AC5: what became of the LINE message about a job. "sentFirst": the first one since the vendor connected. */
export type VendorLineMessage = "sent" | "sentFirst" | "refused" | "unknown";
/** Inside the caller's transaction, for a job of this company. Undefined: nothing to say, the page reads as before. */
export async function vendorLineMessageOn(c: Client, orgId: string, jobId: string): Promise<VendorLineMessage | undefined> {
  return (await c.query<{ message: VendorLineMessage | null }>("SELECT app.ven33_job_message($1,$2) AS message", [orgId, jobId])).rows[0].message ?? undefined;
}

export type VendorPage = {
  name: string; phone: string;
  line: { connectedOn: string; /** Only for an administrator. */ cancel: string | null } | null;
  /** After a cancelled connection: the vendor's open repairs, where the links already sent can be turned off. */
  repairs: { id: string; number: string; title: string; status: string }[];
};
/** 2026/12/23 */
const day = (at: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(at).replaceAll("-", "/");

/** The company has something to do with this vendor's LINE. No row: this person may not see this vendor. */
const VENDOR_PAGE_THERE = "p.messages_on OR p.link IS NOT NULL OR p.cancelled_at IS NOT NULL";
/** The vendor's page (VEN-33-AC7). Null: this person may not see this vendor, or the company has nothing to do with vendors' LINE. */
export async function vendorPage(session: Session, contactId: string): Promise<VendorPage | null> {
  if (session.kind !== "staff" || !isUuid(contactId)) return null;
  session = await guardEffectiveSession(session, "tickets.update");
  if (!can(session, "tickets.update") || !await brandV3EnabledForOrg(session.orgId).catch(() => false)) return null;
  return svc(session.userId, c => withEffectiveAuthority(c, session, "tickets.update", async () => {
    const row = (await c.query<{ name: string; phone: string | null; link: string | null; connected_at: Date | null; cancelled_at: Date | null }>(
      `SELECT name,phone,link::text,connected_at,cancelled_at FROM app.ven33_vendor_page($1,$2,$3) p WHERE ${VENDOR_PAGE_THERE}`, [session.orgId, contactId, session.userId])).rows[0];
    if (!row) return null;
    const repairs = row.cancelled_at && !row.link ? (await c.query<VendorPage["repairs"][number]>(
      "SELECT id::text,number,title,status FROM app.ven33_vendor_repairs($1,$2,$3)", [session.orgId, contactId, session.userId])).rows : [];
    return {
      name: row.name, phone: row.phone ? displayVendorPhone(row.phone) : "",
      line: row.link && row.connected_at ? { connectedOn: day(row.connected_at), cancel: mayCancel(session) ? row.link : null } : null, repairs,
    };
  }));
}
/** The same permissions as app.b135b_admit_admin, which checks them again on the live rows. */
const mayCancel = (session: Session) => session.environment === "live" && session.orgId === session.liveOrgId
  && session.role === "admin" && can(session, "settings.edit");

/** Where the repair page finds the vendor's page. Undefined where vendorPage has nothing for this person: the database asks the same.
 * Inside the caller's transaction. The caller has checked staff, "tickets.update" and Brand 3.0, as vendorPage does. */
export async function vendorPageHrefOn(c: Client, orgId: string, userId: string, contactId: string, ticketId: string): Promise<string | undefined> {
  const { there } = (await c.query<{ there: boolean }>(`SELECT EXISTS (SELECT 1 FROM app.ven33_vendor_page($1,$2,$3) p WHERE ${VENDOR_PAGE_THERE}) AS there`,
    [orgId, contactId, userId])).rows[0];
  return there ? `/m/vendors/${encodeURIComponent(contactId)}?ticket=${encodeURIComponent(ticketId)}` : undefined;
}

/** Someone writing at the same moment can hold a row this needs and wait for one it has. Nothing was written then. */
const RETRY = new Set(["40P01", "40001", "55P03"]);

/** VEN-33-AC7 「取消 LINE 連結」. Administrators only. False: somebody cancelled it a moment ago. */
export async function cancelVendorLine(session: Session, input: { contactId: string; linkId: string }): Promise<boolean> {
  session = await guardEffectiveSession(session, "settings.edit");
  assertStaff(session, ["admin"], "settings.edit");
  if (!mayCancel(session)) throw new FlowError("errors.forbidden");
  if (!isUuid(input.contactId) || !isUuid(input.linkId)) throw new FlowError("errors.notFound");
  for (let attempt = 1; ; attempt++) {
    try {
      return await svc(session.userId, c => withEffectiveAuthority(c, session, "settings.edit", async () => {
        try {
          // app.b135b_admit_admin accepts only a transaction that says which company it is for.
          await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
          return (await c.query<{ cancelled: boolean }>(`SELECT ${HOLD_LIMIT}, app.ven33_cancel($1,$2,$3,$4,$5,$6) AS cancelled`,
            [session.orgId, session.liveOrgId, session.environment, session.sessionId, input.contactId, input.linkId])).rows[0].cancelled;
        } catch (error) {
          const { code, message } = error as { code?: string; message?: string };
          if (code === "P0078") throw new FlowError(message === "changed" ? "errors.joinChanged" : "errors.notFound");
          if (code === "42501") throw new FlowError("errors.forbidden");
          throw error;
        }
      }));
    } catch (error) {
      const code = (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
      if (attempt === 3 || !code || !RETRY.has(code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 100 * attempt));
    }
  }
}
