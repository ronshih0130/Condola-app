import type { Client } from "pg";
import {
  depositAmountAllowed, depositBlock, depositDateAllowed, parseDepositGroup,
  type DepositEntry, type DepositOutcome, type DepositResult, type DepositRow, type Keeper,
} from "@/lib/import-deposit-list";
import { billsRouteEnabledForOrg } from "./b169-bills";
import { receiptsEnabled, receiptAction } from "./b011-receipts";
import { custodianSettingsEnabled } from "./b135b-custodian";
import { guardEffectiveSession, requireEffectivePerm } from "./b017-custom-role-governance";
import { pageBrandV4 } from "./brand-v4";
import { svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { BILL_LEASE_LIMIT } from "./held-leases";
import { can } from "./perms";
import type { Session } from "./types";

const denied = (error: unknown) => {
  const info = error as { code?: string; cause?: { code?: string } } | null;
  return info?.code === "42501" || info?.cause?.code === "42501" ||
    (error instanceof FlowError && error.key === "errors.forbidden");
};
const roles = ["admin", "manager", "accountant"];
const pins = (s: Session) => [s.orgId, s.liveOrgId, s.environment, s.sessionId];
const selectedOrg = "o.id=$1::uuid AND coalesce(o.live_org_id,o.id)=$2::uuid AND o.environment::text=$3";
const importFlag = "o.feature_flags->'import_deposit_list'='true'::jsonb";

export async function importDepositListEnabled(s: Session, transaction = svc) {
  try {
    return await transaction(s.userId, async client => (await client.query<{ enabled: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM public.organizations o WHERE ${selectedOrg} AND ${importFlag}) AS enabled`,
      pins(s).slice(0, 3),
    )).rows[0]?.enabled === true);
  } catch (error) {
    logServerError("import_deposit_flag", error);
    return false;
  }
}

export async function importDepositSwitches(s: Session, transaction = svc, brand = pageBrandV4) {
  try {
    return await importDepositListEnabled(s, transaction) &&
      await receiptsEnabled(s, { transaction }) &&
      await custodianSettingsEnabled(s, { transaction }) &&
      await brand(s.orgId);
  } catch {
    return false;
  }
}

export async function admitImportDeposits(input: Session) {
  if (input.kind !== "staff" || input.needsSandbox || !roles.includes(input.role ?? "")) throw new FlowError("errors.forbidden");
  const pay = await guardEffectiveSession(input, "pay.record");
  const s = await guardEffectiveSession(pay, "props.view");
  if (!can(s, "pay.record") || !can(s, "props.view")) throw new FlowError("errors.forbidden");
  return s;
}

export async function importDepositLinkOffered(session: Session) {
  return await importDepositSwitches(session) && await hasImportDepositRows(session);
}

export async function importDepositBillPreviewOffered(input: Session) {
  try {
    const s = await guardEffectiveSession(input, "stmt.generate");
    return s.kind === "staff" && !s.needsSandbox && can(s, "stmt.generate") && can(s, "pay.record") &&
      await billsRouteEnabledForOrg(s.orgId);
  } catch {
    return false;
  }
}

const active = `l.esign_status='imported' AND l.status='active'
  AND p.archived_at IS NULL AND u.archived_at IS NULL AND r.archived_at IS NULL
  AND NOT app.b124_lease_ended(l.status::text,l.terminated_on,l.moved_out_on,o.today)`;
const fromLease = `JOIN public.leases l ON l.org_id=o.id
  JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id
  JOIN public.units u ON u.org_id=l.org_id AND u.id=l.unit_id
  LEFT JOIN public.rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
  CROSS JOIN LATERAL app.mgt224_first_bill_deposit(l.org_id,l.id) d`;
const outstanding = `${active} AND d.agreed>0 AND d.paid<d.agreed`;
const conflicts = `EXISTS (
    SELECT 1 FROM public.invoices i JOIN public.invoice_lines il ON il.org_id=i.org_id AND il.invoice_id=i.id
    WHERE i.org_id=l.org_id AND i.lease_id=l.id AND i.status<>'void' AND il.charge_type='deposit'
  ) AS "onBill",
  (l.previous_lease_id IS NOT NULL OR EXISTS (
    SELECT 1 FROM public.leases prior
    JOIN public.lease_parties a ON a.org_id=prior.org_id AND a.lease_id=prior.id AND a.role IN ('primary','co_tenant')
    JOIN public.contacts ca ON ca.org_id=a.org_id AND ca.id=a.contact_id
    JOIN public.lease_parties b ON b.org_id=l.org_id AND b.lease_id=l.id AND b.role IN ('primary','co_tenant')
    JOIN public.contacts cb ON cb.org_id=b.org_id AND cb.id=b.contact_id
    WHERE prior.org_id=l.org_id AND prior.unit_id=l.unit_id
      AND prior.start_date<l.start_date AND prior.status<>'cancelled'
      AND (ca.id=cb.id
        OR nullif(lower(btrim(ca.phone_e164)),'')=lower(btrim(cb.phone_e164))
        OR nullif(lower(btrim(ca.display_name)),'')=lower(btrim(cb.display_name)))
  )) AS earlier`;
const org = `SELECT o.id, (statement_timestamp() AT TIME ZONE o.timezone)::date AS today
  FROM public.organizations o WHERE ${selectedOrg} AND ${importFlag}`;
const readKeeper = "app.b135b_read_custodian($1::uuid,$2::uuid,$3::text,$4::uuid,'property',";
type KeeperAnswer = { status?: string; resolved?: unknown } | null;
function keeperOf(answer: KeeperAnswer): Keeper | null {
  return answer?.status === "ok" && (answer.resolved === "company" || answer.resolved === "owner") ? answer.resolved : null;
}

async function setScope(client: Client, s: Session) {
  await client.query("SET LOCAL statement_timeout='5s'");
  await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [s.orgId, s.environment]);
}

export async function hasImportDepositRows(input: Session, transaction = svc): Promise<boolean> {
  try {
    const s = await admitImportDeposits(input);
    return await transaction(s.userId, async client => {
      await setScope(client, s);
      await requireEffectivePerm(client, s, "pay.record");
      await requireEffectivePerm(client, s, "props.view");
      const { rows } = await client.query<{ offered: boolean }>(`
        WITH selected AS (${org})
        SELECT EXISTS (SELECT 1 FROM selected o ${fromLease} WHERE ${outstanding}) AS offered`, pins(s).slice(0, 3));
      return rows[0]?.offered === true;
    });
  } catch (error) {
    if (!denied(error)) logServerError("import_deposit_list_offer", error);
    return false;
  }
}

type ListFact = Omit<DepositRow, "keeper" | "block"> & { custody: KeeperAnswer; onBill: boolean; earlier: boolean };
export async function readImportDeposits(input: Session, transaction = svc): Promise<
  { state: "ready"; today: string; rows: DepositRow[]; canSetKeeper: boolean } | { state: "unavailable" | "notAllowed" }
> {
  try {
    const s = await admitImportDeposits(input);
    return await transaction(s.userId, async client => {
      await setScope(client, s);
      await requireEffectivePerm(client, s, "pay.record");
      await requireEffectivePerm(client, s, "props.view");
      const { rows } = await client.query<{ today: string; fact: ListFact | null }>(`
        WITH selected AS (${org}), candidates AS MATERIALIZED (
          SELECT l.id AS "leaseId", p.id AS "propertyId", concat_ws(' · ',p.name,u.label,r.label) AS place,
            l.start_date::text AS start, btrim(l.currency) AS currency, d.agreed::text AS "amountMinor", d.paid::text AS "paidMinor",
            ${conflicts}
          FROM selected o ${fromLease}
          WHERE ${outstanding}
          ORDER BY place,l.id LIMIT $5
        )
        SELECT o.today::text AS today, CASE WHEN f."leaseId" IS NOT NULL THEN to_jsonb(f) ||
          jsonb_build_object('custody',${readKeeper}f."propertyId"),'tenant',(
            SELECT c.display_name FROM public.lease_parties lp
            JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
            WHERE lp.org_id=o.id AND lp.lease_id=f."leaseId" AND lp.role='primary' ORDER BY lp.id LIMIT 1
          )) END AS fact
        FROM selected o LEFT JOIN candidates f ON true ORDER BY f.place,f."leaseId"`, [...pins(s), BILL_LEASE_LIMIT]);
      if (!rows.length) return { state: "notAllowed" };
      return { state: "ready", today: rows[0].today, canSetKeeper: s.role === "admin" && can(s, "settings.edit"), rows: rows.flatMap(({ fact }) => {
        if (!fact) return [];
        const { custody, onBill, earlier, ...row } = fact;
        const keeper = keeperOf(custody);
        const block = row.paidMinor !== "0" ? "partRecorded" :
          depositBlock(keeper, onBill, earlier) ?? (depositAmountAllowed(row.amountMinor) ? null : "amountLimit");
        return [{ ...row, keeper, block }];
      }) };
    });
  } catch (error) {
    if (denied(error)) return { state: "notAllowed" };
    logServerError("import_deposit_list_read", error);
    return { state: "unavailable" };
  }
}

type WrittenFacts = { today: string; start: string; eligible: boolean; agreed: string; paid: string; currency: string;
  onBill: boolean; earlier: boolean; custody: KeeperAnswer };

async function writtenFacts(client: Client, s: Session, leaseId: string) {
  return (await client.query<WrittenFacts>(`
    WITH selected AS (${org})
    SELECT o.today::text AS today, l.start_date::text AS start, (${active}) AS eligible, d.agreed::text AS agreed, d.paid::text AS paid,
      btrim(l.currency) AS currency, ${conflicts}, ${readKeeper}p.id) AS custody
    FROM selected o ${fromLease} WHERE l.id=$5::uuid`, [...pins(s), leaseId])).rows[0];
}

/** What a repeated request says: "saved" only while the record it made then still stands, with its date. */
async function repeatedOutcome(client: Client, s: Session, row: DepositEntry, receiptId: unknown): Promise<DepositOutcome | undefined> {
  const facts = await writtenFacts(client, s, row.leaseId);
  if (!facts) return "unavailable";
  if (facts.paid === "0") return "changed";
  if (receiptId === undefined || facts.paid !== facts.agreed) return "alreadyRecorded";
  const { rows } = await client.query<{ result: { status?: string; receipts?: { receiptId: string; revision: number; eventType: string; receivedOn: string }[] } }>(
    "SELECT app.b011_receipt_access($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,'read','{}'::jsonb) AS result", [...pins(s), row.leaseId]);
  const receipts = rows[0]?.result.receipts;
  if (rows[0]?.result.status !== "ready" || !receipts) return "unavailable";
  const own = receipts.filter(receipt => receipt.receiptId === receiptId).sort((a, b) => b.revision - a.revision)[0];
  return own?.eventType === "receipt" && own.receivedOn === row.receivedOn ? undefined : "alreadyRecorded";
}

class RefuseReceipt extends Error {
  constructor() { super("Bulk security deposit receipt refused"); }
}

async function recordDeposit(s: Session, row: DepositEntry, transaction: typeof svc): Promise<DepositOutcome> {
  try {
    const before = await transaction(s.userId, async client => {
      await setScope(client, s);
      return (await client.query<{ today: string; amount: string | null; paid: string; currency: string }>(`
        WITH selected AS (${org})
        SELECT o.today::text AS today,l.deposit_amount_minor::text AS amount,d.paid::text AS paid,btrim(l.currency) AS currency
        FROM selected o JOIN public.leases l ON l.org_id=o.id
          CROSS JOIN LATERAL app.mgt224_first_bill_deposit(l.org_id,l.id) d WHERE l.id=$4::uuid`,
      [...pins(s).slice(0, 3), row.leaseId])).rows[0];
    }, { readOnly: true });
    if (!before) return "notAllowed";
    if (!depositDateAllowed(row.receivedOn, before.today)) return "invalidDate";
    // The agreed amount was changed to none, or to more than can be recorded, after the page was opened.
    const amount = before.amount;
    if (!depositAmountAllowed(amount)) return before.paid === "0" ? "changed" : "alreadyRecorded";

    let refused: DepositOutcome | undefined;
    let limitReason: DepositOutcome | undefined;
    let replay: DepositOutcome | undefined;
    const result = await receiptAction(s, async () => ({
      action: "record",
      form: { leaseId: row.leaseId, requestId: row.requestId, receivedOn: row.receivedOn, amountMinor: amount, method: null },
    }), {
      // The request gate checked the switches. The writer rechecks its switch under lock.
      enabled: async () => true,
      transaction: (user, write) => transaction(user, async client => {
        let answer;
        try {
          answer = await write(client);
          await requireEffectivePerm(client, s, "props.view");
        } catch (error) {
          if (denied(error)) refused = "notAllowed";
          throw error;
        }
        if (!answer || typeof answer !== "object" || !("status" in answer)) throw new Error("Missing receipt result");
        // New receipts still hold the writer's locks and are taken back when a check fails.
        if (answer.status === "saved" && "replayed" in answer && answer.replayed === true) {
          replay = await repeatedOutcome(client, s, row, "receiptId" in answer ? answer.receiptId : null);
        } else if (answer.status === "conflict") {
          // The same number with another amount: the agreed deposit was changed after an earlier press.
          replay = await repeatedOutcome(client, s, row, undefined);
        } else if (answer.status === "saved") {
          const facts = await writtenFacts(client, s, row.leaseId);
          const keeper = facts && keeperOf(facts.custody);
          if (!facts?.eligible) refused = "notAllowed";
          else if (!depositDateAllowed(row.receivedOn, facts.today)) refused = "invalidDate";
          else if (row.fromStart && row.receivedOn !== facts.start) refused = "startChanged";
          else if (!keeper) refused = "noKeeper";
          else if (facts.onBill) refused = "onBill";
          else if (facts.earlier) refused = "earlierLease";
          else if (facts.agreed !== row.amountMinor || amount !== facts.agreed ||
                   before.currency !== facts.currency || keeper !== row.keeper) refused = "changed";
          else if (facts.paid !== facts.agreed) refused = "alreadyRecorded";
          if (refused) throw new RefuseReceipt();
        } else if (answer.status === "over_receipt" || answer.status === "limit") {
          // The agreed amount can fall while the writer is waiting for its lease lock.
          const facts = await writtenFacts(client, s, row.leaseId);
          if (facts && facts.paid !== "0") limitReason = "alreadyRecorded";
          else if (facts && facts.agreed !== row.amountMinor) limitReason = "changed";
        }
        return answer;
      }, { isolation: "read committed", errorLog: "caller" }).catch(error => {
        if (refused) throw error;
        logServerError("import_deposit_write", error);
        throw new Error("Unconfirmed receipt transaction");
      }),
    });
    if (refused) return refused;
    switch (result.status) {
      case "saved": return replay ?? "saved";
      case "conflict": return replay ?? "alreadyRecorded";
      case "over_receipt":
      case "limit": return limitReason ?? "unavailable";
      case "custodian_missing": return "noKeeper";
      case "invalid": return "invalidDate";
      case "disabled":
      case "not_found":
      case "forbidden":
      case "state": return "notAllowed";
      default: return "unavailable";
    }
  } catch (error) {
    logServerError("import_deposit_write", error);
    return "unavailable";
  }
}

export async function saveImportDeposits(input: Session, read: () => Promise<unknown>, transaction = svc): Promise<DepositResult[] | null> {
  const s = await admitImportDeposits(input);
  const rows = parseDepositGroup(await read());
  if (!rows) return null;
  const results: DepositResult[] = [];
  for (const row of rows) results.push({ leaseId: row.leaseId, status: await recordDeposit(s, row, transaction) });
  return results;
}
