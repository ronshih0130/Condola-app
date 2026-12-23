import { staffRepairTodayTurns, type RepairMatter, type StaffRepairTurns } from "./b3-repair-turns";
import { turnDayNumber } from "./b3-payment-turns";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { vendorLinkOn } from "./vendor-link-rules";
import type { Session } from "./types";

/** MGT-149-AC5 why clauses, and MGT-206-AC4: a link not sent yet isn't one that expired or was stopped. */
export type RepairWhy = "declined" | "link" | "unshared";
export type TodayRepairRow = Omit<RepairMatter, "jobDeclined"> & { title: string; why: RepairWhy | null; dayNumber: number | null;
  /** The tenant the repair's own page names (the lease's main tenant, when staff named nobody). Absent when there is none. */ tenant?: string };
export type TodayRepairs = { state: "off" | "unavailable" } | {
  state: "ready"; counts: Extract<StaffRepairTurns, { state: "ready" }>["counts"]; yourTurn: number;
  mine: TodayRepairRow[]; others: TodayRepairRow[];
};
export type RepairJobFacts = { title: string; activeJob: boolean; expired: boolean; unshared: boolean; lastRevoked: boolean; tenant?: string | null };

/**
 * R6 and a marked R8-blocked dispatch explain a decline even if the link later expired.
 * Other blocked rows need evidence of a link problem to show a reason.
 */
export function repairWhy(matter: Pick<RepairMatter, "rule" | "jobDeclined">, facts: Omit<RepairJobFacts, "title" | "tenant">, enhanced: boolean): RepairWhy | null {
  if (matter.rule === "R6") return "declined";
  if (matter.rule !== "R8-blocked") return null;
  if (matter.jobDeclined === true) return "declined";
  if (facts.activeJob) return facts.expired ? "link" : enhanced && facts.unshared ? "unshared" : null;
  return facts.lastRevoked ? "link" : null;
}
export function repairDayNumber(matter: Pick<RepairMatter, "since" | "sinceExact" | "timezone">, now = new Date()): number | null {
  return matter.since && matter.sinceExact ? turnDayNumber({ since: matter.since, sinceExact: true, timezone: matter.timezone }, now) : null;
}

export type RepairFactRow = RepairJobFacts & { id: string };
/** `org` and `ids` are SQL parameters. */
export const repairFactsSql = (org: string, ids: string) => `SELECT t.id::text, t.title, rc.display_name AS tenant,
              j.id IS NOT NULL AS "activeJob",
              coalesce(j.expires_at <= now(), false) AS expired,
              coalesce(j.sharing_approved_at IS NULL, false) AS unshared,
              coalesce((SELECT h.revoked_at IS NOT NULL FROM repair_vendor_jobs h
                 WHERE h.org_id = t.org_id AND h.ticket_id = t.id ORDER BY h.created_at DESC, h.id DESC LIMIT 1), false) AS "lastRevoked"
         FROM maintenance_tickets t
         LEFT JOIN contacts rc ON rc.org_id = t.org_id AND rc.id = t.reported_by_contact_id
         LEFT JOIN repair_vendor_jobs j ON j.org_id = t.org_id AND j.ticket_id = t.id AND j.active AND j.revoked_at IS NULL
        WHERE t.org_id = ${org} AND t.id = ANY(${ids}::uuid[])`;
/** The rows the signed-in person may see (row security); every asked repair must be among them. */
export function repairFactsFrom(ids: string[], rows: RepairFactRow[]): Record<string, RepairJobFacts> {
  const facts = Object.fromEntries(rows.map(({ id, ...row }) => [id, row]));
  if (ids.some(id => !facts[id])) throw new Error("Missing repair row facts");
  return facts;
}
/** Presentation lookup only (repair item, its tenant's name and why facts) for the ≤100 matters already admitted by the gateway. */
async function repairFacts(session: Session, ids: string[]): Promise<{ enhanced: boolean; facts: Record<string, RepairJobFacts> }> {
  session = await guardEffectiveSession(session, "tickets.update");
  assertPerm(session, "tickets.update");
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "tickets.update", async () => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    const org = (await client.query<{ feature_flags: unknown; vendor_link: unknown }>(
      "SELECT feature_flags, (SELECT value FROM platform_settings WHERE key = 'vendor_link') AS vendor_link FROM organizations WHERE id = $1",
      [session.orgId])).rows[0];
    if (!org) throw new Error("Missing repair organization");
    return { enhanced: vendorLinkOn(org.vendor_link, org.feature_flags, session.orgId), facts: repairFactsFrom(ids, (await client.query<RepairFactRow>(repairFactsSql("$1", "$2"), [session.orgId, ids])).rows) };
  }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}

/** The B6 sentences approved for each holder (MGT-149-AC2); anything else fails honestly (T-FAIL), never invented text. */
const APPROVED_STEPS: Record<string, readonly string[]> = {
  manager: ["confirm_cost", "dispatch", "re_estimate", "in_progress"], owner: ["approve_estimate"], vendor: ["do_repair", "report_cost"],
};
export function approvedRepairSentence(m: Pick<RepairMatter, "holder" | "step">): boolean {
  return APPROVED_STEPS[m.holder]?.includes(m.step) === true;
}
type Deps = { turns?: typeof staffRepairTodayTurns; facts?: typeof repairFacts; now?: () => Date };
/** Throws on failure; readTodayTurn maps forbidden to off and anything else to unavailable. */
export async function todayRepairRows(session: Session, deps: Deps = {}): Promise<TodayRepairs> {
  const turns = await (deps.turns ?? staffRepairTodayTurns)(session);
  if (turns.state !== "ready") return turns;
  // P-MNT sees no repair rows on 今天 (MGT-149-AC7); the maintenance projection carries no turn facts.
  if (turns.projection === "maintenance") return { state: "off" };
  const matters = [...turns.mine, ...turns.others];
  if (!matters.every(approvedRepairSentence)) throw new Error("Repair turn has no approved sentence");
  let lookup: Awaited<ReturnType<typeof repairFacts>> = { enhanced: false, facts: {} };
  if (matters.length) {
    try { lookup = await (deps.facts ?? repairFacts)(session, matters.map(m => m.ticketId)); }
    // The gateway admitted these rows; a denial on their presentation lookup is a failure, not an absent source.
    catch (error) { throw error instanceof FlowError && error.key === "errors.forbidden" ? new Error("Repair row facts denied") : error; }
  }
  const { enhanced, facts } = lookup;
  const now = (deps.now ?? (() => new Date()))();
  const row = (m: RepairMatter): TodayRepairRow => {
    const fact = facts[m.ticketId];
    if (!fact) throw new Error("Missing repair row facts");
    const { jobDeclined, ...matter } = m, tenant = fact.tenant?.trim();
    return { ...matter, title: fact.title, why: repairWhy({ rule: matter.rule, jobDeclined }, fact, enhanced), dayNumber: repairDayNumber(m, now), ...(tenant ? { tenant } : {}) };
  };
  return { state: "ready", counts: turns.counts, yourTurn: turns.yourTurn, mine: turns.mine.map(row), others: turns.others.map(row) };
}
