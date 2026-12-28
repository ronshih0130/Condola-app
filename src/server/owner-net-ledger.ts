import { guardEffectiveSession, withEffectiveAuthority, withEffectiveReadAuthority } from "@/server/b017-custom-role-governance";
import type { Client } from "pg";
import { tx } from "./db";
import { sqlStateForLog } from "./errors";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import { monetarySnapshot, resolveStatements, statementHistory, type Figures, type StatementLine } from "./statement-current";
import { calculateStatement, type IssuedFee } from "./statement-calculation";
import { appendStatementDetail, buildStatementDetail } from "./statement-version-detail";
import { lockOwnerMonths } from "./owner-open-month";
import { FlowError } from "./errors";
import { tooMuchText } from "./expense-correction-view";
import { correctAfterVersion, tooMuchToken } from "./statement-corrections";
import { currentOwnerTransferStaff } from "./owner-transfer-period-lock";
import { produceNotificationEvent } from "./notification-event-producers";
import type { BigFeeRule, OwnerNetSnapshot } from "./owner-net-ledger-rules";
import { MockReportDeliveryAdapter, type ReportDeliveryInput, type ReportDeliveryResult } from "./report-delivery-adapter";
import type { Session } from "./types";
import { ownerNetLedgerEnabled } from "./owner-net-ledger-flags";

export { ownerNetLedgerEnabled, type OwnerNetFlag } from "./owner-net-ledger-flags";

type Statement = { id: string; owner_contact_id: string; currency: string; period_start: string; period_end: string; status: string; minor_unit: number; timezone: string; issued_at: string | null };
type StatementActor = { version_no: number; actor_role: string | null; actor_name: string | null };
type VersionSummary = { id: string; version_no: number; reason: string; actor_user_id: string; created_at: string; snapshot: OwnerNetSnapshot };
type VersionItems = { lines?: StatementLine[]; deposit?: string | null;
  feeTerms?: Pick<Figures, "feeKind" | "feePercentBp" | "feeHybridMode" | "feeFixedMinor" | "feeReturned"> };
function versionItems(doc: Figures & { lines: StatementLine[] }): VersionItems {
  const { lines, deposit, feeKind, feePercentBp, feeHybridMode, feeFixedMinor, feeReturned } = doc;
  return { lines, deposit, ...(feeHybridMode && { feeTerms: { feeKind, feePercentBp, feeHybridMode, feeFixedMinor, feeReturned } }) };
}
export type VersionView = VersionSummary & StatementActor & VersionItems;
export type DeliveryView = { id: string; version_id: string | null; channel: "email"; result: ReportDeliveryResult; adapter: "mock"; actor_user_id: string; created_at: string };
export type RecordStatementVersionInput = { statementId: string; requestId: string; reason: string; previewFingerprint?: string;
  /** MGT-198-AC8k: the token of what staff read about money that this version deducts too much. */ seen?: string };
const unavailable = { state: "unavailable" as const };
function validSession(s: Session) { return !s.needsSandbox && [s.userId,s.orgId].every(isUuid) && ["live","sandbox"].includes(s.environment); }
function writer(s: Session) { return validSession(s) && s.kind === "staff" && can(s,"stmt.generate"); }
export { writer as isStatementWriter };
async function statementFor(client: Client, s: Pick<Session, "orgId">, id: string) {
  return (await client.query<Statement>(`SELECT st.id::text,st.owner_contact_id::text,st.currency::text,st.period_start::text,st.period_end::text,st.status::text,
    cu.minor_unit,st.issued_at::text,
    (SELECT timezone FROM public.organizations WHERE id=$1) AS timezone
    FROM public.owner_statements st JOIN public.currencies cu ON cu.code=st.currency WHERE st.org_id=$1 AND st.id=$2
    AND (app.is_member(st.org_id) OR (st.status='issued' AND app.is_my_contact(st.owner_contact_id)))`,[s.orgId,id])).rows[0] ?? null;
}
async function versionsFor(client: Client, id: string) {
  return (await client.query<VersionSummary>(`SELECT id::text,version_no,reason,actor_user_id::text,created_at::text,snapshot
    FROM app.b014_statement_versions_for($1) ORDER BY version_no DESC`,[id])).rows;
}

export async function ownerNetLedgerView(session: Session, statementId: string) {
  session = await guardEffectiveSession(session, "stmt.view");
  if (!validSession(session) || !isUuid(statementId)) return null;
  try {
    return await tx(session.userId,async client => withEffectiveAuthority(client, session, "stmt.view", async () => {
      if (!await ownerNetLedgerEnabled(client,session.orgId)) return null;
      const statement = await statementFor(client,session,statementId);
      if (!statement) return null;
      const [current] = await resolveStatements(client, session, "list", [statement.id]);
      if (!current || current.unavailable) return null;
      const summaries = await versionsFor(client,statement.id);
      if ((summaries[0]?.id ?? null) !== current.versionId || (summaries[0]?.version_no ?? 1) !== current.versionNo) return null;
      const history = await statementHistory(client, session, statement.id, summaries.map(v => v.id));
      if (!history.has(current.versionId)) return null;
      const { rows } = await client.query<StatementActor>(
        "SELECT version_no,actor_role,actor_name FROM app.b014_statement_actors_for($1)", [statement.id]);
      const actors = new Map(rows.map(actor => [actor.version_no, actor]));
      const issuer = actors.get(1);
      const base = history.get(null);
      const original: VersionItems & { issuedAt: string | null; issuedBy: string | null; issuedByRole: string | null; snapshot?: ReturnType<typeof monetarySnapshot> } = {
        issuedAt: statement.issued_at, issuedBy: issuer?.actor_name ?? null, issuedByRole: issuer?.actor_role ?? null,
        ...(base ? { snapshot: monetarySnapshot(base), ...versionItems(base) } : {}),
      };
      const versions: VersionView[] = summaries.flatMap(v => {
        const actor = actors.get(v.version_no);
        const version = { ...v, actor_role: actor?.actor_role ?? null, actor_name: actor?.actor_name ?? null };
        const document = history.get(v.id);
        if (!document) return session.kind === "staff" ? [version] : [];
        return [{ ...version, ...versionItems(document) }];
      });
      const canRecord = statement.status === "issued" && writer(session) && await currentOwnerTransferStaff(client,session);
      const staff = session.kind === "staff" && (await client.query<{ member: boolean }>(`SELECT app.is_member($1) AS member`,[session.orgId])).rows[0].member;
      const deliveries = staff && await ownerNetLedgerEnabled(client,session.orgId,"monthly_report_delivery")
        ? (await client.query<DeliveryView>(`SELECT id::text,version_id::text,channel,result,adapter,actor_user_id::text,created_at::text FROM app.b014_delivery_events_for($1)`,[statement.id])).rows : null;
      return { latest: versions[0] ?? null, versions, canRecord, deliveries, currency: statement.currency, minorUnit: statement.minor_unit,
        original, staff, timezone: statement.timezone };
    }),{orgId:session.orgId,environment:session.environment},{isolation:"repeatable read",readOnly:true});
  } catch { return null; }
}

/** MGT-27: the only capability exposed on an incomplete correction is
 * append. Recheck the document refusal and the writer in one snapshot. */
export async function canRecoverStatement(session: Session, statementId: string): Promise<boolean> {
  session = await guardEffectiveSession(session, "stmt.generate");
  if (!writer(session) || !can(session, "stmt.view") || !isUuid(statementId)) return false;
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "stmt.generate", async () => {
    if (!await ownerNetLedgerEnabled(client, session.orgId) || !await currentOwnerTransferStaff(client, session)) return false;
    const [current] = await resolveStatements(client, session, "list", [statementId]);
    if (!current?.unavailable || current.status !== "issued") return false;
    // An unavailable base or a missing/denied version history is not recoverable.
    const { rows } = await client.query<{ corrected: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM app.b014_statement_versions_for($1) WHERE version_no >= 2) AS corrected`,
      [statementId]);
    return rows[0]?.corrected === true;
  }), { orgId: session.orgId, environment: session.environment }, { isolation: "repeatable read", readOnly: true });
}

/** MGT-197-AC4: a correction charges what the issued report charged. Every report issued here names its rule, or null for none;
 * a row without either (imported or seeded) says nothing, so the rule in force counts as before. */
async function issuedFee(client: Client, orgId: string, statementId: string): Promise<IssuedFee> {
  type Stored = Partial<BigFeeRule> & { name?: string | null };
  const stored = (await client.query<{ fee: Stored | null }>(
    "SELECT fee_rule_snapshot AS fee FROM public.owner_statements WHERE org_id=$1 AND id=$2", [orgId, statementId])).rows[0]?.fee;
  if (!stored) return "unrecorded";
  const scale = stored.rounding === undefined ? {} : { rounding: stored.rounding };
  if (stored.kind) return { kind: stored.kind, hybrid_mode: stored.hybrid_mode ?? null, percent_bp: stored.percent_bp ?? null,
    fixed_amount_minor: stored.fixed_amount_minor ?? null, minimum_minor: stored.minimum_minor ?? null, name: stored.name ?? "", ...scale };
  return stored.name === null ? { name: null, ...scale } : "unrecorded";
}

async function calculateSnapshot(client: Client, session: Pick<Session, "orgId">, statement: Statement) {
  const calc = await calculateStatement(client,session.orgId,statement.owner_contact_id,statement.period_start.slice(0,7),
    await issuedFee(client,session.orgId,statement.id));
  if (calc.currency !== statement.currency || calc.start !== statement.period_start || calc.end !== statement.period_end) throw new Error("Statement period mismatch");
  return { detail: buildStatementDetail(statement.id, calc), calc };
}

/** MGT-182-AC9: what a correction of this report would count of each payment, or null when its amounts can't be worked out. It runs the real
 * calculation and saves nothing, so 月結 never holds a month for a report that nobody can correct, or one that still fits.
 * A database that is busy or too slow is no answer, so that error goes on. The caller has checked who may read the reports. */
export async function correctionReceipts(client: Client, orgId: string, statementId: string) {
  await client.query("SAVEPOINT correction_calculates");
  try {
    const statement = await statementFor(client, { orgId }, statementId);
    if (statement?.status !== "issued") return null;
    return (await calculateSnapshot(client, { orgId }, statement)).detail.receipts;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT correction_calculates");
    if (/^(08|40|55|57)/.test(sqlStateForLog(error) ?? "")) throw error;
    return null;
  } finally {
    await client.query("RELEASE SAVEPOINT correction_calculates");
  }
}

export async function recordStatementVersion(session: Session, input: RecordStatementVersionInput) {
  session = await guardEffectiveSession(session, "stmt.generate");
  if (!writer(session) || !input || !isUuid(input.statementId) || !isUuid(input.requestId)) return unavailable;
  // An advisory-lock wait does not refresh a repeatable-read snapshot. Retry
  // the whole calculation after a competing version commits, never just INSERT.
  for (let attempt = 0; attempt < 3; attempt++) {
    // Takes the whole version back. A savepoint can't: the version's amounts are only accepted in the transaction that made it.
    const stop = new FlowError("errors.statementPreviewChanged");
    let warning: {state:"too_much";seen:string;notes:string[]} | undefined;
    try {
      return await tx(session.userId,async client => withEffectiveAuthority(client, session, "stmt.generate", async () => {
        if (!await ownerNetLedgerEnabled(client,session.orgId) || !await currentOwnerTransferStaff(client,session)) return unavailable;
        if (typeof input.reason !== "string" || input.reason !== input.reason.trim() || input.reason.length < 1 || input.reason.length > 500) return {state:"invalid" as const};
        const statement = await statementFor(client,session,input.statementId);
        if (!statement || statement.status !== "issued") return unavailable;
        // An identical retry returns the committed version before any recalculation;
        // a different statement/reason/actor under the same request id fails closed.
        const prior = (await client.query<{id:string;statement_id:string;reason:string;actor_user_id:string}>(
          `SELECT id::text,statement_id::text,reason,actor_user_id::text FROM app.b014_version_for_request($1,$2)`,
          [statement.id,input.requestId])).rows[0];
        if (prior) return prior.statement_id === statement.id && prior.reason === input.reason && prior.actor_user_id === session.userId
          ? {state:"recorded" as const,versionId:prior.id} : unavailable;
        // MGT-200-AC8: an item can't move to another month while this correction reads them (owner-open-month.ts).
        await lockOwnerMonths(client, session.orgId);
        const { detail, calc } = await calculateSnapshot(client,session,statement);
        // MGT-27 / RD-02: a recategorized expense can change the offset base
        // after issue. Check any pending preview before admitting a new version.
        if (input.previewFingerprint !== undefined && input.previewFingerprint !== calc.fingerprint) {
          return {state:"preview_changed" as const};
        }
        const result = await client.query<{id:string}>(`SELECT app.b014_record_statement_version($1,$2,$3,$4::jsonb)::text AS id`,
          [statement.id,input.requestId,input.reason,JSON.stringify(detail.snapshot)]);
        await appendStatementDetail(client, statement.id, result.rows[0].id, calc, detail);
        const tooMuch = await correctAfterVersion(client, session.orgId, statement.id);
        // Staff read it before the version is issued. Until then nothing of it is kept.
        if (tooMuch.length && input.seen !== tooMuchToken(tooMuch)) {
          warning = {state:"too_much",seen:tooMuchToken(tooMuch),notes:tooMuch.map(found => tooMuchText(found, session.locale))};
          throw stop;
        }
        await produceNotificationEvent(client,session.orgId,"statement_version",result.rows[0].id);
        return {state:"recorded" as const,versionId:result.rows[0].id};
      }),{orgId:session.orgId,environment:session.environment},{isolation:"repeatable read"});
    } catch (error) {
      if (error === stop && warning) return warning;
      const cause = error instanceof Error ? error.cause as {code?:string;constraint?:string} | undefined : undefined;
      const concurrentVersion = cause?.code === "23505" && [
        "b014_statement_versions_org_id_statement_id_version_no_key",
        "b014_statement_versions_org_id_request_id_key",
      ].includes(cause.constraint ?? "");
      if (cause?.code !== "40001" && !concurrentVersion) return unavailable;
    }
  }
  return unavailable;
}

export async function recordReportDelivery(session: Session, input: ReportDeliveryInput) {
  session = await guardEffectiveSession(session, "stmt.generate");
  if (!writer(session) || !input || !isUuid(input.statementId) || !isUuid(input.requestId) || (input.versionId !== null && !isUuid(input.versionId))) return unavailable;
  try {
    return await tx(session.userId,async client => withEffectiveAuthority(client, session, "stmt.generate", async () => {
      if (!await ownerNetLedgerEnabled(client,session.orgId) || !await ownerNetLedgerEnabled(client,session.orgId,"monthly_report_delivery") ||
          !await currentOwnerTransferStaff(client,session)) return unavailable;
      const statement = await statementFor(client,session,input.statementId);
      if (!statement || statement.status !== "issued") return unavailable;
      const versionId = input.versionId?.toLowerCase() ?? null;
      if (versionId !== null && !(await versionsFor(client,statement.id)).some(v=>v.id===versionId)) return unavailable;
      const result = await new MockReportDeliveryAdapter().deliver(input);
      const event = await client.query<{id:string}>(`SELECT app.b014_record_delivery_event($1,$2,$3,$4)::text AS id`,
        [statement.id,input.versionId,input.requestId,result]);
      return {state:"recorded" as const,result,eventId:event.rows[0].id};
    }),{orgId:session.orgId,environment:session.environment});
  } catch { return unavailable; }
}
