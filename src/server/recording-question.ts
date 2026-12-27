import type { Client } from "pg";
import { dictionary, type Locale } from "../i18n";
import { mgt226Copy } from "../i18n/lanes/brand-v3-mgt226";
import { asService } from "./b109b-run-split";
import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { formatDate, moneyLabel } from "./format";
import { toMinor } from "./money";
import { paymentsToShow, recordedPaymentsOn, recordedValue, type NewEntry } from "./one-transfer";
import { requireOrgScope } from "./org-guard";
import { ALLOCATION_BILLS_SQL, type AllocationInvoice } from "./payment-allocation";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** What staff typed. */
export type TypedPayment = { leaseId: string; amountMajor: number; paidOn: string };
/** MGT-226-AC10: the question in words, for the two forms that record money. `of` is what it is about. */
export type RecordingQuestion = { of: TypedPayment; shown: string; ask: string; typed: string; rows: { id: string; report: boolean; text: string }[] };
export type SameRecordedResult = { ok: true } | { ok: false; reason: "changed" | "failed" };

function typedOf(body: unknown): TypedPayment | null {
  const { leaseId, amountMajor, paidOn } = (body !== null && typeof body === "object" ? body : {}) as Record<string, unknown>;
  return typeof leaseId === "string" && isUuid(leaseId) && typeof amountMajor === "number" && Number.isFinite(amountMajor) && toMinor(amountMajor) > 0
    && typeof paidOn === "string" && /^\d{4}-\d{2}-\d{2}$/.test(paidOn) ? { leaseId, amountMajor, paidOn } : null;
}
async function recordedOn(client: Client, session: Session, typed: TypedPayment) {
  const lease = (await client.query<{ currency: string }>("SELECT currency::text FROM leases WHERE id=$1 AND org_id=$2", [typed.leaseId, session.orgId])).rows[0];
  if (!lease) throw new FlowError("errors.notFound");
  const entry = { leaseId: typed.leaseId, currency: lease.currency, amount_minor: String(toMinor(typed.amountMajor)), paidOn: typed.paidOn } satisfies NewEntry;
  const invoices = (await client.query<AllocationInvoice>(`SELECT id::text,balance_minor::text,period_start::text FROM invoices WHERE org_id=$1 AND lease_id=$2 AND ${ALLOCATION_BILLS_SQL}`, [session.orgId, typed.leaseId])).rows;
  return { entry, payments: await recordedPaymentsOn(client, session.orgId, entry, invoices) };
}
async function staffWhoRecord(input: Session): Promise<Session | null> {
  const session = await guardEffectiveSession(input, "pay.record");
  return session.kind === "staff" && can(session, "pay.record") ? session : null;
}

/** After recordPayment refused with errors.paymentMaybeRecorded. Null: nothing to ask (any more). A row says nothing about another
 * report that was closed as that payment: string 10 stands only in the confirm panel. */
export async function recordingQuestion(input: Session, body: unknown, locale: Locale): Promise<RecordingQuestion | null> {
  const session = await staffWhoRecord(input), typed = typedOf(body);
  if (!session || !typed) return null;
  const { entry, payments } = await tx(session.userId, client => withEffectiveReadAuthority(client, session, "pay.record", () => recordedOn(client, session, typed)),
    requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
  return inWords(session, typed, entry, payments, locale);
}
/** The same question inside a transaction that saves, about the bills as they are there (MGT-245). */
export async function questionOn(client: Client, session: Session, typed: TypedPayment, locale: Locale): Promise<RecordingQuestion | null> {
  await assertCustomAuthorityOn(client, session, "pay.record");
  const { entry, payments } = await recordedOn(client, session, typed);
  return inWords(session, typed, entry, payments, locale);
}
type Recorded = Awaited<ReturnType<typeof recordedOn>>;
function inWords(session: Session, typed: TypedPayment, entry: Recorded["entry"], payments: Recorded["payments"], locale: Locale): RecordingQuestion | null {
  if (!payments.length) return null;
  const c = mgt226Copy(locale), rows = paymentsToShow(payments);
  const money = (minor: string) => moneyLabel(minor, entry.currency, locale), date = (day: string) => formatDate(day, locale, session.calendar, dictionary(locale));
  return { of: typed, shown: recordedValue(entry, payments), ask: rows.some(row => row.amountMinor === entry.amount_minor) ? c.question : c.questionAmount,
    typed: c.received(money(entry.amount_minor), date(typed.paidOn), []),
    rows: rows.map(row => ({ id: row.id, report: row.report,
      text: (row.report ? c.transferredFor : c.received)(money(row.amountMinor), date(row.paidOn), row.months.map(month => Number(month.slice(5)))) })) };
}

/**
 * MGT-226-AC10: 「是同一筆」. Nothing is recorded, so the money counts only while what the person saw still does. A reversal that is
 * under way is waited for; one that is already saved, or another payment that fits by now, answers "changed".
 */
export async function sameAsRecorded(input: Session, body: unknown): Promise<SameRecordedResult> {
  const session = await staffWhoRecord(input), typed = typedOf(body);
  const shown = (body as { recordedShown?: unknown } | null)?.recordedShown;
  if (!session || !typed || typeof shown !== "string" || !/^[a-f0-9]{64}$/.test(shown)) return { ok: false, reason: "failed" };
  try {
    const same = await tx(session.userId, client => withEffectiveAuthority(client, session, "pay.record", async () => {
      await client.query("SET LOCAL lock_timeout='3s'");
      const before = await recordedOn(client, session, typed);
      await asService(client, () => client.query("SELECT 1 FROM public.payments WHERE org_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE", [session.orgId, before.payments.map(row => row.id)]));
      const { entry, payments } = await recordedOn(client, session, typed);
      return payments.length > 0 && recordedValue(entry, payments) === shown;
    }), requireOrgScope(session));
    return same ? { ok: true } : { ok: false, reason: "changed" };
  } catch (error) {
    if (!(error instanceof FlowError)) logServerError("mgt226_same_recorded", error);
    return { ok: false, reason: "failed" };
  }
}
