import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority, withEffectiveReadAuthority } from "@/server/b017-custom-role-governance";
import type { Client } from "pg";
import { tx } from "./db";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import { checkStatement, monetarySnapshot, resolveStatements, statementHistory, type Figures, type StatementLine } from "./statement-current";
import { calculateStatement } from "./statement-calculation";
import { appendStatementDetail, buildStatementDetail } from "./statement-version-detail";
import { currentOwnerTransferStaff, lockOwnerTransferPeriod } from "./owner-transfer-period-lock";
import { produceNotificationEvent } from "./notification-event-producers";
import { type OwnerNetSnapshot } from "./owner-net-ledger-rules";
import { MockReportDeliveryAdapter, type ReportDeliveryInput, type ReportDeliveryResult } from "./report-delivery-adapter";
import type { Session } from "./types";
import { ownerNetLedgerEnabled } from "./owner-net-ledger-flags";
import { statementDeliveryEnabledOn, type DeliveryView } from "./statement-delivery";

export { ownerNetLedgerEnabled, type OwnerNetFlag } from "./owner-net-ledger-flags";
export type { DeliveryView } from "./statement-delivery";

type Statement = { id: string; owner_contact_id: string; currency: string; period_start: string; period_end: string; status: string; minor_unit: number; issued_at: string | null; issued_by: string | null; issued_by_name: string | null };
export type VersionView = { id: string; version_no: number; reason: string; actor_user_id: string; actor_name: string | null; created_at: string; snapshot: OwnerNetSnapshot; lines?: StatementLine[]; deposit?: string | null };
export type RecordStatementVersionInput = { statementId: string; requestId: string; reason: string; previewFingerprint?: string };
type RecordVersionResult =
  | { state: "unavailable" | "invalid" | "preview_changed" }
  | ({ state: "recorded"; versionId: string } & (
    { eventId: string; result: ReportDeliveryResult } | { eventId?: never; result?: never }
  ));
const unavailable = { state: "unavailable" as const };
function validSession(s: Session) { return !s.needsSandbox && [s.userId,s.orgId].every(isUuid) && ["live","sandbox"].includes(s.environment); }
function writer(s: Session) { return validSession(s) && s.kind === "staff" && can(s,"stmt.generate"); }
async function statementFor(client: Client, s: Session, id: string) {
  return (await client.query<Statement>(`SELECT st.id::text,st.owner_contact_id::text,st.currency::text,st.period_start::text,st.period_end::text,st.status::text,
    cu.minor_unit,st.issued_at::text,st.issued_by::text,
    (SELECT pr.display_name FROM public.profiles pr WHERE pr.id=st.issued_by) AS issued_by_name
    FROM public.owner_statements st JOIN public.currencies cu ON cu.code=st.currency WHERE st.org_id=$1 AND st.id=$2
    AND (app.is_member(st.org_id) OR (st.status='issued' AND app.is_my_contact(st.owner_contact_id)))`,[s.orgId,id])).rows[0] ?? null;
}
async function versionsFor(client: Client, id: string) {
  return (await client.query<VersionView>(`SELECT id::text,version_no,reason,actor_user_id::text,actor_name,created_at::text,snapshot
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
      const base = history.get(null);
      const original: { issuedAt: string | null; issuedBy: string | null; snapshot?: ReturnType<typeof monetarySnapshot>; lines?: StatementLine[]; deposit?: string | null } = {
        issuedAt: statement.issued_at, issuedBy: statement.issued_by_name,
        ...(base ? { snapshot: monetarySnapshot(base), lines: base.lines, deposit: base.deposit } : {}),
      };
      const versions: VersionView[] = summaries.flatMap(v => {
        const document = history.get(v.id);
        if (!document) return session.kind === "staff" ? [v] : [];
        return [{ ...v, lines: document.lines, deposit: document.deposit }];
      });
      const canRecord = statement.status === "issued" && writer(session) && await currentOwnerTransferStaff(client,session);
      const staff = session.kind === "staff" && (await client.query<{ member: boolean }>(`SELECT app.is_member($1) AS member`,[session.orgId])).rows[0].member;
      const deliveries = staff && await ownerNetLedgerEnabled(client,session.orgId,"monthly_report_delivery")
        ? (await client.query<DeliveryView>(`SELECT id::text,version_id::text,channel,result,adapter,actor_user_id::text,created_at::text
            FROM app.b014_delivery_events_for($1) e ORDER BY e.created_at DESC,e.id`,[statement.id])).rows : null;
      return { latest: versions[0] ?? null, versions, canRecord, deliveries, currency: statement.currency, minorUnit: statement.minor_unit,
        original, staff };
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

async function calculateSnapshot(client: Client, session: Session, statement: Statement) {
  const calc = await calculateStatement(client,session.orgId,statement.owner_contact_id,statement.period_start.slice(0,7));
  if (calc.currency !== statement.currency || calc.start !== statement.period_start || calc.end !== statement.period_end) throw new Error("Statement period mismatch");
  return { detail: buildStatementDetail(statement.id, calc), calc };
}

async function deliverOn(client: Client, input: ReportDeliveryInput) {
  const result = await new MockReportDeliveryAdapter().deliver(input);
  const event = await client.query<{id: string}>(`SELECT app.b014_record_delivery_event($1,$2,$3,$4)::text AS id`,
    [input.statementId, input.versionId, input.requestId, result]);
  const eventId = event.rows[0]?.id;
  if (!isUuid(eventId)) throw new Error("Missing statement delivery receipt");
  return { state: "recorded" as const, result, eventId };
}

/** Only the admitted correction transaction can request this exact receipt.
 * The staff delivery reader omits the delivery request ID and the version
 * lookup exposes only the version's request ID. A read-only exact match needs
 * this local role switch until a gated receipt lookup exists. The matching
 * transaction timestamp excludes a later standalone send using the same key. */
async function pairedReceiptOn(client: Client, session: Session, input: RecordStatementVersionInput, versionId: string) {
  await client.query("SET LOCAL ROLE NONE");
  const { rows } = await client.query<{eventId: string; result: ReportDeliveryResult}>(
    `SELECT e.id::text AS "eventId", e.result
       FROM app.b014_report_delivery_events e
       JOIN app.b014_statement_versions v
         ON v.org_id=e.org_id AND v.statement_id=e.statement_id AND v.id=e.version_id
        AND v.request_id=e.request_id AND v.actor_user_id=e.actor_user_id AND v.created_at=e.created_at
      WHERE e.org_id=$1 AND e.statement_id=$2 AND e.request_id=$3 AND e.version_id=$4
        AND e.org_id::text=current_setting('app.active_org_id',true)
        AND app.has_role(e.org_id,'{admin,accountant}'::public.org_role[]) AND e.actor_user_id=auth.uid()`,
    [session.orgId, input.statementId, input.requestId, versionId],
  );
  await client.query("SET LOCAL ROLE authenticated");
  return rows[0];
}

export async function recordStatementVersion(session: Session, input: RecordStatementVersionInput,
  redeliver?: { expectedVersionId: string | null }): Promise<RecordVersionResult> {
  session = await guardEffectiveSession(session, "stmt.generate");
  if (!writer(session) || !input || !isUuid(input.statementId) || !isUuid(input.requestId)) return unavailable;
  if (session.role !== "admin" && session.role !== "accountant") return unavailable;
  if (redeliver && (!can(session, "stmt.view") || (redeliver.expectedVersionId !== null && !isUuid(redeliver.expectedVersionId)))) return unavailable;
  try {
    return await tx(session.userId, async lockClient => {
      await lockOwnerTransferPeriod(lockClient, session.orgId);
      // The transaction pooler supports transaction locks. Establish the
      // accounting snapshot on a separate transaction after the lock wait.
      return recordVersionUnderPeriodLock(session, input, redeliver);
    }, { orgId: session.orgId, environment: session.environment }, { readOnly: true });
  } catch { return unavailable; }
}

async function recordVersionUnderPeriodLock(session: Session, input: RecordStatementVersionInput,
  redeliver?: { expectedVersionId: string | null }): Promise<RecordVersionResult> {
  // An advisory-lock wait does not refresh a repeatable-read snapshot. Retry
  // the whole calculation after a competing version commits, never just INSERT.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await tx(session.userId,async client => withEffectiveAuthority(client, session, "stmt.generate", async () => {
        const enabled = redeliver ? await statementDeliveryEnabledOn(client, session.orgId) : await ownerNetLedgerEnabled(client, session.orgId);
        if (!enabled || !await currentOwnerTransferStaff(client,session)) return unavailable;
        if (redeliver) await assertCustomAuthorityOn(client, session, "stmt.view");
        if (typeof input.reason !== "string" || input.reason !== input.reason.trim() || input.reason.length < 1 || input.reason.length > 500) return {state:"invalid" as const};
        const statement = await statementFor(client,session,input.statementId);
        if (!statement || statement.status !== "issued") return unavailable;
        // An identical retry returns the committed version before any recalculation;
        // a different statement/reason/actor under the same request id fails closed.
        const prior = (await client.query<{id:string;statement_id:string;reason:string;actor_user_id:string}>(
          `SELECT id::text,statement_id::text,reason,actor_user_id::text FROM app.b014_version_for_request($1,$2)`,
          [statement.id,input.requestId])).rows[0];
        if (prior) {
          if (prior.statement_id !== statement.id || prior.reason !== input.reason || prior.actor_user_id !== session.userId) return unavailable;
          if (!redeliver) return { state: "recorded" as const, versionId: prior.id };
          const receipt = await pairedReceiptOn(client, session, input, prior.id);
          return receipt ? { state: "recorded" as const, versionId: prior.id, ...receipt } : unavailable;
        }
        if (redeliver) {
          const { rows } = await client.query<{ doc: Figures }>(
            `SELECT app.statement_document($1,'staff',$2,'list') AS doc`, [statement.id, session.sessionId],
          );
          const current = checkStatement(rows[0]?.doc, false, session);
          if (current.versionId !== (redeliver.expectedVersionId?.toLowerCase() ?? null)) return { state: "preview_changed" as const };
        }
        const { detail, calc } = await calculateSnapshot(client,session,statement);
        // MGT-27 / RD-02: a recategorized expense can change the offset base
        // after issue. Check any pending preview before admitting a new version.
        if (input.previewFingerprint !== undefined && input.previewFingerprint !== calc.fingerprint) {
          return {state:"preview_changed" as const};
        }
        const result = await client.query<{id:string}>(`SELECT app.b014_record_statement_version($1,$2,$3,$4::jsonb)::text AS id`,
          [statement.id,input.requestId,input.reason,JSON.stringify(detail.snapshot)]);
        const versionId = result.rows[0]?.id;
        if (!isUuid(versionId)) throw new Error("Missing correction version");
        await appendStatementDetail(client, statement.id, versionId, calc, detail);
        await produceNotificationEvent(client,session.orgId,"statement_version",versionId);
        if (!redeliver) return { state: "recorded" as const, versionId };
        const delivered = await deliverOn(client, { statementId: statement.id, versionId, requestId: input.requestId });
        return { ...delivered, versionId };
      }),{orgId:session.orgId,environment:session.environment},{isolation:"repeatable read"});
    } catch (error) {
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
      if (!await statementDeliveryEnabledOn(client, session.orgId) ||
          !await currentOwnerTransferStaff(client,session)) return unavailable;
      const statement = await statementFor(client,session,input.statementId);
      if (!statement || statement.status !== "issued") return unavailable;
      const versionId = input.versionId?.toLowerCase() ?? null;
      if (versionId !== null && !(await versionsFor(client,statement.id)).some(v=>v.id===versionId)) return unavailable;
      return deliverOn(client, { ...input, statementId: statement.id, versionId });
    }),{orgId:session.orgId,environment:session.environment});
  } catch { return unavailable; }
}
