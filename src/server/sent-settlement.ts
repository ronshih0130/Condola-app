import { admit, type Deps as OwnerDeps } from "./b092-owner-units";
import { receiptsEnabled } from "./b011-receipts";
import { brandV3EnabledForOrg } from "./brand-v3";
import { svc } from "./db";
import { depositSettlementView, type SettlementPositionView } from "./deposit-settlement";
import { logServerError } from "./errors";
import { settlementMinor } from "../lib/deposit-settlement";
import type { Session } from "./types";

/**
 * TEN-48 / OWN-22: the settlement the company has sent, for the tenants who sign the lease and for the property's current
 * owner. depositSettlementView decides who reads; this picks the fields the page shows, by name, and nothing else leaves it.
 */
export type SentLine = { lineId: string; category: string; note: string | null; amountMinor: string; corrected: boolean; priorMinor: string | null; /** Its description or its files were changed. */ edited: boolean; /** Its name before, if that was changed. */ oldName: string | null; files: string[] };
export type SentVersion = { versionNo: number; sentAt: string; depositMinor: string; totalMinor: string; lines: SentLine[]; removed: { category: string; amountMinor: string }[];
  /** What this version put in that the one before it didn't have, and the deposit it had. */
  added: { category: string; amountMinor: string }[]; priorDepositMinor: string | null };
export type SentSettlement = {
  settlementId: string; leaseId: string;
  /** The company that sent it. */
  firm: string;
  /** The home of this lease. An owner may have several homes, and a tenant several leases in one company. */
  place: string | null;
  currency: string; minorUnit: number; position: SettlementPositionView;
  /** The newest first. */
  versions: SentVersion[];
  refunds: { amountMinor: string; on: string }[]; topups: { amountMinor: string; on: string; /** MGT-236-AC14: the mark alone, never the reason or the name. */ voided: boolean }[];
};
/** none: this reader may see it, and nothing was sent yet. */
export type SentSettlementRead = { state: "off" | "forbidden" | "unavailable" } | { state: "none"; firm: string } | { state: "ready"; view: SentSettlement };

type Row = Record<string, unknown>;
const bad = (): never => { throw new Error("Invalid sent settlement"); };
const list = (v: unknown): Row[] => Array.isArray(v) && v.every(x => x && typeof x === "object") ? v as Row[] : bad();
const text = (v: unknown): string => typeof v === "string" ? v : bad();
const minor = (v: unknown): string => settlementMinor(v) ? v as string : bad();
const day = (v: unknown): string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : bad();

export function sentSettlementOf(view: Row & { settlementId: string; position: SettlementPositionView | null }, firm: string, place: string | null = null): SentSettlement {
  if (!view.position || !Number.isInteger(view.minorUnit)) return bad();
  const raw = list(view.versions);
  const versions = raw.map((v, i): SentVersion => {
    if (!Number.isInteger(v.versionNo) || !Number.isFinite(Date.parse(text(v.sentAt)))) return bad();
    const before = i ? list(raw[i - 1].lines) : [], lines = list(v.lines), prior = i ? minor(raw[i - 1].depositMinor) : null;
    const files = (line: Row) => list(line.evidence).map(e => text(e.assetId)).sort().join();
    return {
      versionNo: v.versionNo as number, sentAt: v.sentAt as string, depositMinor: minor(v.depositMinor), totalMinor: minor(v.totalMinor),
      priorDepositMinor: prior === v.depositMinor ? null : prior,
      added: i ? lines.filter(l => !before.some(b => b.lineId === l.copiedFromLineId)).map(l => ({ category: text(l.category), amountMinor: minor(l.amountMinor) })) : [],
      lines: lines.map(l => {
        const old = before.find(b => b.lineId === l.copiedFromLineId), note = l.note === null ? null : text(l.note);
        const priorMinor = old && old.amountMinor !== l.amountMinor ? minor(old.amountMinor) : null;
        const edited = Boolean(old && ((old.note ?? null) !== note || files(old) !== files(l))), oldName = old && old.category !== l.category ? text(old.category) : null;
        return { lineId: text(l.lineId), category: text(l.category), note, amountMinor: minor(l.amountMinor), priorMinor, edited, oldName, corrected: priorMinor !== null || edited || oldName !== null,
          files: list(l.evidence).map(e => text(e.evidenceId)) };
      }),
      removed: list(v.removed).flatMap(r => {
        const old = before.find(b => b.lineId === r.copiedFromLineId);
        return old ? [{ category: text(old.category), amountMinor: minor(old.amountMinor) }] : [];
      }),
    };
  });
  if (versions.at(-1)?.versionNo !== view.position.versionNo) return bad();
  return {
    settlementId: view.settlementId, leaseId: text(view.leaseId), firm, place, currency: text(view.currency), minorUnit: view.minorUnit as number,
    position: view.position, versions: versions.reverse(),
    refunds: list(view.refunds).map(r => ({ amountMinor: minor(r.amountMinor), on: day(r.paidOn) })),
    topups: list(view.topups).map(r => ({ amountMinor: minor(r.amountMinor), on: day(r.receivedOn), voided: r.voided === undefined ? false : r.voided === true || bad() })),
  };
}

const PLACE = "p.name || ' ' || u.label || coalesce(' ' || r.label, '')";
const PLACE_JOINS = `JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id JOIN public.units u ON u.org_id=l.org_id AND u.id=l.unit_id
  LEFT JOIN public.rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id`;

export async function sentSettlement(session: Session, leaseId: string, deps: { v3?: typeof brandV3EnabledForOrg; transaction?: typeof svc } = {}): Promise<SentSettlementRead> {
  if (session.kind !== "tenant" && session.kind !== "owner") return { state: "forbidden" };
  if (!(await (deps.v3 ?? brandV3EnabledForOrg)(session.orgId))) return { state: "off" };
  const read = await depositSettlementView(session, leaseId, deps);
  if (read.state !== "ready" && read.state !== "none") return { state: read.state };
  try {
    // With deposit_settlement off the gateway answers as if nothing was sent, to anybody.
    if (read.state === "none" && !(await receiptsEnabled(session, deps))) return { state: "off" };
    const named = await (deps.transaction ?? svc)(session.userId, async client => (await client.query<{ firm: string; place: string }>(
      `SELECT o.name AS firm, ${PLACE} AS place FROM public.leases l JOIN public.organizations o ON o.id=l.org_id ${PLACE_JOINS} WHERE l.org_id=$1 AND l.id=$2`, [session.orgId, leaseId])).rows[0]);
    if (read.state !== "ready") return { state: "none", firm: text(named?.firm) };
    return { state: "ready", view: sentSettlementOf(read.view, text(named?.firm), named.place) };
  }
  catch (error) { logServerError("sent_settlement", error); return { state: "unavailable" }; }
}

export type OwnerSettlementRow = { leaseId: string; place: string; /** The day the tenant left, or leaves by the notice that was given; without either, the last day of the lease. */ leftOn: string };

/** The way in for the owner: the latest sent settlements of the properties owned today. An empty unit has no page of its own. */
export async function ownerSentSettlements(input: Session, deps: OwnerDeps = {}): Promise<OwnerSettlementRow[]> {
  try {
    const session = await admit(input, deps);
    if ("state" in session) return [];
    return await (deps.transaction ?? svc)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
      // The gateway decides per lease again; this only lists the leases it may be asked about.
      const { rows } = await client.query<OwnerSettlementRow>(`WITH leases AS MATERIALIZED (
          SELECT l.id, ${PLACE} AS place, coalesce(l.moved_out_on, l.terminated_on, n.planned_on, l.end_date)::text AS left_on FROM public.leases l JOIN public.organizations o ON o.id=l.org_id ${PLACE_JOINS}
          LEFT JOIN LATERAL app.read_effective_move_out_notice(l.org_id, l.id, (clock_timestamp() AT TIME ZONE p.timezone)::date) n ON true
          WHERE l.org_id=$1 AND l.status IN ('active','ended','terminated') AND EXISTS (
            SELECT 1 FROM public.property_owners po JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
            WHERE po.org_id=l.org_id AND po.property_id=l.property_id AND c.user_id=$5 AND c.is_owner AND c.archived_at IS NULL
              AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
              AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date))
          ORDER BY l.status='active', coalesce(l.moved_out_on, l.terminated_on, n.planned_on, l.end_date) DESC NULLS LAST, l.id LIMIT 200
        ), read AS MATERIALIZED (SELECT x.*, app.b011_view($1,$2,$3,$4,'owner',x.id) AS view FROM leases x)
        SELECT x.id::text AS "leaseId", x.place, x.left_on AS "leftOn" FROM read x WHERE x.view IS NOT NULL ORDER BY x.left_on DESC, x.id`,
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, session.userId]);
      return rows;
    });
  } catch (error) {
    logServerError("owner_sent_settlements", error);
    return [];
  }
}
