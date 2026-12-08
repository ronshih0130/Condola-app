import { bigintMinor } from "../lib/deposit-topup";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/**
 * B-094 RO-RENEW R1 (OWN-36-AC1…AC4; Brand 3.0 frame RO-RENEW): on the owner's 首頁,
 *  - the renewal question under the owner's rule 「每次都問我」 (B-091), for a lease ending within 60 days;
 *  - the one-line notice of a signed renewal, and of a tenant's move-out notice.
 * One service-only gateway call per read or write; each gateway repeats its own admission (env/live tuple, live
 * session, brand_v3, lease_renewal, owner_renewal_v1 and owner_rules flags, PR-015 current owner).
 * The answer is the owner's intent in the B-071 stream (source 屋主 App). In-app only: nothing is sent outside the app.
 * R2 also asks under 「租金不降就交給管理方」 for a saved lower-rent proposal.
 */
export const RENEWAL_CHOICES = ["renew", "decline", "undecided"] as const;
export type RenewalChoice = typeof RENEWAL_CHOICES[number];
type Place = { property: string; unit: string | null; room: string | null };
type ProposalRent = { rentMinor: string; currency: string; minorUnit: number };
export type RenewalQuestion = Place & { leaseId: string; tenant: string | null; endDate: string; revision: number; proposalRevision: number; proposalRent: ProposalRent | null; undecided: boolean };
export type RenewalSigned = Place & { leaseId: string; tenant: string | null; endDate: string | null; rentMinor: string; frequency: string; currency: string; minorUnit: number };
export type RenewalMoveOut = Place & { leaseId: string; tenant: string | null; plannedOn: string };
export type OwnerRenewalHome = { state: "off" | "forbidden" | "unavailable" }
  | { state: "ready"; rule: string; today: string; questions: RenewalQuestion[]; renewed: RenewalSigned[]; moveOuts: RenewalMoveOut[] };
export type OwnerRenewalAnswerInput = { requestId: string; leaseId: string; expectedRevision: number; expectedProposalRevision: number; choice: string };
export type OwnerRenewalAnswerResult =
  | { ok: true; revision: number; choice: RenewalChoice; replayed: boolean }
  | { ok: false; reason: "off" | "forbidden" | "invalid" | "not_found" | "conflict" | "failed" };
type Deps = { v3?: typeof brandV3ReadForOrg; transaction?: typeof svc };

const str = (v: unknown): v is string => typeof v === "string";
const uuid = (v: unknown): v is string => str(v) && isUuid(v);
const date = (v: unknown): v is string => str(v) && /^\d{4}-\d{2}-\d{2}$/.test(v);
const revision = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 2147483647;
const choice = (v: unknown): v is RenewalChoice => RENEWAL_CHOICES.includes(v as RenewalChoice);
const optional = (v: unknown) => v === null || str(v);
const place = (v: Record<string, unknown>) => str(v.property) && optional(v.unit) && optional(v.room) && optional(v.tenant) && uuid(v.leaseId);
const validProposalRent = (value: unknown): value is ProposalRent => {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return bigintMinor(r.rentMinor) && str(r.currency) && /^[A-Z]{3}$/.test(r.currency)
    && Number.isInteger(r.minorUnit) && (r.minorUnit as number) >= 0 && (r.minorUnit as number) <= 4;
};
const denied = (error: unknown) => {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === "42501" || e?.cause?.code === "42501" || (error instanceof FlowError && error.key === "errors.forbidden");
};
const scoped = (s: Session) => uuid(s.orgId) && uuid(s.liveOrgId) && uuid(s.sessionId) && ["live", "sandbox"].includes(s.environment);
const PIN = "SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)";

async function admitOwner(input: Session, deps: Deps): Promise<Session | { state: "off" | "forbidden" }> {
  if (!(await (deps.v3 ?? brandV3ReadForOrg)(input.orgId))) return { state: "off" };
  const session = await guardEffectiveSession(input, null);
  if (session.kind !== "owner" || !scoped(session)) return { state: "forbidden" };
  return session;
}

/** Validates the gateway's snapshot; anything unexpected is an error (shown as 「再試一次」), never a guess. */
export function parseOwnerRenewalHome(value: unknown): Omit<Extract<OwnerRenewalHome, { state: "ready" }>, "state"> | null {
  if (value === null || value === undefined) return null;
  const v = value as Record<string, unknown>;
  if (!v || !str(v.rule) || !date(v.today) || !Array.isArray(v.questions) || !Array.isArray(v.renewed) || !Array.isArray(v.moveOuts)) throw new Error("Invalid owner renewal home");
  for (const q of v.questions as Record<string, unknown>[])
    if (!q || !place(q) || !date(q.endDate) || !revision(q.revision) || !revision(q.proposalRevision) || typeof q.undecided !== "boolean"
      || (v.rule === "delegate_unless_lower" ? q.proposalRevision === 0 || !validProposalRent(q.proposalRent) : q.proposalRent !== null))
      throw new Error("Invalid renewal question");
  for (const r of v.renewed as Record<string, unknown>[])
    if (!r || !place(r) || !(r.endDate === null || date(r.endDate)) || !str(r.rentMinor) || !/^\d{1,19}$/.test(r.rentMinor) || !str(r.frequency)
      || !str(r.currency) || !Number.isInteger(r.minorUnit)) throw new Error("Invalid renewal notice");
  for (const m of v.moveOuts as Record<string, unknown>[])
    if (!m || !place(m) || !date(m.plannedOn)) throw new Error("Invalid move-out notice");
  return v as Omit<Extract<OwnerRenewalHome, { state: "ready" }>, "state">;
}

/** OWN-36-AC1…AC3: the owner's own renewal questions and notices for 首頁. */
export async function ownerRenewalHome(input: Session, deps: Deps = {}): Promise<OwnerRenewalHome> {
  try {
    const session = await admitOwner(input, deps);
    if ("state" in session) return session;
    const home = await (deps.transaction ?? svc)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '3s'");
      await client.query("SET LOCAL lock_timeout = '1s'");
      await client.query(PIN, [session.orgId, session.environment]);
      const row = (await client.query<{ result: unknown }>("SELECT app.b094_owner_renewal_home($1::uuid,$2::uuid,$3::text,$4::uuid) AS result",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId])).rows[0];
      if (!row) throw new Error("Missing owner renewal snapshot");
      return parseOwnerRenewalHome(row.result);
    }, { isolation: "repeatable read" });
    return home ? { state: "ready", ...home } : { state: "off" };
  } catch (error) {
    if (denied(error)) return { state: "forbidden" };
    logServerError("b094_owner_renewal_home", error);
    return { state: "unavailable" };
  }
}

/** OWN-36-AC1/AC4: 要續租 / 不續租 / 尚未決定. A failure records nothing; the same request id replays its result. */
export async function answerOwnerRenewal(input: Session, form: OwnerRenewalAnswerInput, deps: Deps = {}): Promise<OwnerRenewalAnswerResult> {
  try {
    const session = await admitOwner(input, deps);
    if ("state" in session) return { ok: false, reason: session.state };
    if (!form || !uuid(form.requestId) || !uuid(form.leaseId) || !revision(form.expectedRevision) || !revision(form.expectedProposalRevision) || !choice(form.choice)) return { ok: false, reason: "invalid" };
    // READ COMMITTED: the gateway waits on the B-071 context locks first and admits afterwards in a fresh snapshot.
    const result = await (deps.transaction ?? svc)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query("SET LOCAL lock_timeout = '2s'");
      await client.query(PIN, [session.orgId, session.environment]);
      return (await client.query<{ result: Record<string, unknown> | null }>(
        "SELECT app.b094_owner_renewal_answer($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::integer,$8::integer,$9::text) AS result",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, form.requestId, form.leaseId, form.expectedRevision, form.expectedProposalRevision, form.choice])).rows[0]?.result ?? null;
    }, { isolation: "read committed" });
    const status = result?.status;
    if (status === "saved" && revision(result?.revision) && choice(result?.choice) && typeof result?.replayed === "boolean")
      return { ok: true, revision: result.revision, choice: result.choice, replayed: result.replayed };
    if (status === "disabled") return { ok: false, reason: "off" };
    if (status === "invalid" || status === "not_found" || status === "conflict") return { ok: false, reason: status };
    logServerError("b094_owner_renewal_answer", new Error(`Unexpected owner renewal result ${String(status)}`));
    return { ok: false, reason: "failed" };
  } catch (error) {
    if (denied(error)) return { ok: false, reason: "forbidden" };
    logServerError("b094_owner_renewal_answer", error);
    return { ok: false, reason: "failed" };
  }
}

/**
 * MGT-138 company-wide privacy: when the company hides tenant names from owners, every tenant name is removed here,
 * on the server, before anything reaches the page (the copy then says 「租客」). Sample names keep their display form.
 */
export function maskOwnerRenewalTenants(home: OwnerRenewalHome, showName: boolean, display: (name: string) => string = name => name): OwnerRenewalHome {
  if (home.state !== "ready") return home;
  const tenant = <T extends { tenant: string | null }>(row: T): T => ({ ...row, tenant: showName && row.tenant ? display(row.tenant) : null });
  return { ...home, questions: home.questions.map(tenant), renewed: home.renewed.map(tenant), moveOuts: home.moveOuts.map(tenant) };
}
