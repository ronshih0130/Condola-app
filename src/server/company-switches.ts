import { cache } from "react";
import { LEASE_RENEWAL_FLAG_SQL } from "./b071-renewal-lane";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { pricingTrialOn } from "./b056-trial-rules";
import { roomInviteFlagSql } from "./portal-tenant-gate";
import type { Session } from "./types";

/**
 * One read of a company's switches for one page render. The 3.0 shell and 今天 asked for them one by one, five statements
 * each (BEGIN, claims, role, the switch, COMMIT). Configuration only: the company's name and switches, never a
 * permission and never business rows. React's `cache` keeps the answer for this request and this company only; outside a
 * render every call reads again. A failed read THROWS: each caller keeps its own rule for that.
 */
const PAIRED = ["maint_unit_assign", "payment_results_v2", "photo_repair_v1", "billing_previews", "lease_end_invoices", "today_pipeline", "notification_center_v2", "bank_matching", "daily_ops_panel", "owner_group"] as const;
export type CompanySwitch = (typeof PAIRED)[number];
export type CompanySwitches = {
  name: string;
  /** Company switch AND platform switch AND allow list: DAILY_OPS_FLAG_SQL, one row per key. */
  on: Partial<Record<CompanySwitch, boolean>>;
  /** app.b042_flag_on('today_dash'), asked for the live company also in the sandbox. */
  today: boolean;
  room_invite: boolean;
  /** 續約 is on for the company (LEASE_RENEWAL_FLAG_SQL). */
  renewal: boolean;
  flags: unknown;
  pricing_trial: unknown; move_out: unknown; vendor_link: unknown; tenant_thread: unknown; rent_mail: unknown;
};

export const COMPANY_SWITCHES_SQL = `SELECT o.name, o.feature_flags AS flags,
  (SELECT jsonb_object_agg(k.key, (${DAILY_OPS_FLAG_SQL.replaceAll("$2", "k.key")})) FROM unnest($2::text[]) k(key)) AS "on",
  app.b042_flag_on('today_dash', coalesce(o.live_org_id, o.id)) AS today,
  ${roomInviteFlagSql("o.id")} AS room_invite,
  (${LEASE_RENEWAL_FLAG_SQL}) AS renewal,
  (SELECT value FROM public.platform_settings WHERE key = 'pricing_trial') AS pricing_trial,
  (SELECT value FROM public.platform_settings WHERE key = 'move_out_notice') AS move_out,
  (SELECT value FROM public.platform_settings WHERE key = 'vendor_link') AS vendor_link,
  (SELECT value FROM public.platform_settings WHERE key = 'tenant_thread_create') AS tenant_thread,
  (SELECT value FROM public.platform_settings WHERE key = 'rent_reminder_mail') AS rent_mail
 FROM public.organizations o WHERE o.id = $1`;

export const readCompanySwitches = cache(async (orgId: string): Promise<CompanySwitches> => {
  const { query } = await import("./db");
  const row = (await query<CompanySwitches>(COMPANY_SWITCHES_SQL, [orgId, PAIRED])).rows[0];
  if (!row) throw new Error("Missing company switches");
  return row;
});

export async function companySwitchOn(orgId: string, key: CompanySwitch): Promise<boolean> {
  return (await readCompanySwitches(orgId)).on[key] === true;
}
/** b056-trial.ts pricingTrialOnFor's rule on the same two values. */
export async function trialSwitchOn(orgId: string): Promise<boolean> {
  const row = await readCompanySwitches(orgId);
  return pricingTrialOn(row.pricing_trial, row.flags, orgId);
}
/** leaseEndFlagOn's rule (b124-lease-end.ts): the item flag and its allow list, and the company's own brand_v3. */
export const leaseEndSwitchOn = (switches: Pick<CompanySwitches, "on" | "flags">): boolean =>
  switches.on.lease_end_invoices === true && ownSwitch(switches, "brand_v3");
/** Company switch alone, exactly true. */
export function ownSwitch(switches: Pick<CompanySwitches, "flags">, key: string): boolean {
  const flags = switches.flags;
  return !!flags && typeof flags === "object" && !Array.isArray(flags) && (flags as Record<string, unknown>)[key] === true;
}

const NO_TRYOUT = { property: false, lease: false, statement: false, repair: false };
/** The 3.0 shell shows the company's name and nothing else of loadManagerChrome, whose rule this keeps: a custom role or
 * a failed read shows no name. `session` is this request's own, so its company was just resolved from the membership. */
export async function loadShellV3(session: Session) {
  const name = session.customRole ? "" : await readCompanySwitches(session.orgId).then(row => row.name, () => "");
  return { flags: NO_TRYOUT, firm: { name }, badge: { pending: 0, tickets: 0 } };
}
