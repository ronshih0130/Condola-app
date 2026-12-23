import type { Client } from "pg";
import type { LeaseStepRow } from "../../lib/b3-today";
import { guardEffectiveSession } from "../b017-custom-role-governance";
import { brandV3ReadForOrg } from "../brand-v3";
import { consentCoversCurrent } from "../consent";
import { FlowError } from "../errors";
import { roomInviteFlagSql } from "../portal-tenant-gate";
import { CURRENT_CALLER_SQL } from "../record-archive-caller";
import { isUuid } from "../repair-rules";
import { LEASE_STEPS_SQL } from "../today-lease-steps";
import type { Session } from "../types";
import { esignEnabled, esignOrgSql, management } from "./access";
import { inviteFailuresSql, inviteFailureTurn, type InviteFailureTurns } from "./create-signing-state";
import { liveSessionSql, OPEN_SIGNINGS_SQL, SIGNING_AUTHORIZE_SQL, signingMemberSql, type OpenSigningRow } from "./v3";

/** The caller's transaction has its limits, company and environment before `work` runs, so the first statement has them too. */
type Read = <T>(work: (client: Client) => Promise<T>) => Promise<T>;
type Signings = { state: "ready"; rows: OpenSigningRow[] } | { state: "off" };
type Admission = { esign: boolean; live: boolean; caller: boolean; room_invite: boolean; member: { role: string; paused: boolean } | null; v2: unknown; v3: unknown };
type Steps = { state: "ready"; rows: LeaseStepRow[] } | { state: "off" };
export type TodaySignings = { signings: PromiseSettledResult<Signings>; leaseSteps: PromiseSettledResult<Steps>; inviteFailures: PromiseSettledResult<InviteFailureTurns> };

/** The checks of companySigningsToday3 and readInviteFailureTurns, each its own reader's text, answered together.
 * $1 session, $2 user, $3 org, $4 live org, $5 environment, $6 kind, $7 role. */
const ADMISSION_SQL = `SELECT EXISTS (${esignOrgSql("$3", "$5", "$4")}) AS esign,
  EXISTS (${liveSessionSql("$1", "$2")}) AS live,
  EXISTS (${CURRENT_CALLER_SQL}) AS caller,
  ${roomInviteFlagSql("$3::uuid")} AS room_invite,
  (SELECT to_jsonb(m) FROM (${signingMemberSql("$3", "$2")}) m) AS member,
  (SELECT feature_flags->'brand_v2' FROM organizations WHERE id=$3) AS v2,
  (SELECT feature_flags->'brand_v3' FROM organizations WHERE id=$3) AS v3`;
/** $1 org, $2 the viewer, $3 to $5 which lists are asked. */
const LISTS_SQL = `SELECT
  CASE WHEN $3::boolean THEN (SELECT coalesce(jsonb_agg(to_jsonb(a)), '[]'::jsonb) FROM (${OPEN_SIGNINGS_SQL}) a) END AS signings,
  CASE WHEN $4::boolean THEN (SELECT coalesce(jsonb_agg(to_jsonb(d)), '[]'::jsonb) FROM (${inviteFailuresSql()}) d) END AS invites,
  CASE WHEN $5::boolean THEN (SELECT coalesce(jsonb_agg(to_jsonb(s)), '[]'::jsonb) FROM (${LEASE_STEPS_SQL}) s) END AS steps`;
type Lists = { signings: OpenSigningRow[] | null; invites: { invitationId: string; leaseId: string; name: string; failedAt: string }[] | null; steps: LeaseStepRow[] | null };

const off = { state: "off" } as const;
/** The readers' own rule: refused or not found is an absent list, anything else is a failure. */
const refused = (error: unknown) => error instanceof FlowError && ["errors.forbidden", "errors.notFound"].includes(error.key);
async function settle<T>(read: () => Promise<T>): Promise<PromiseSettledResult<T | typeof off>> {
  try { return { status: "fulfilled", value: await read() }; }
  catch (reason) { return refused(reason) ? { status: "fulfilled", value: off } : { status: "rejected", reason }; }
}

/**
 * 今天's signing sources (MGT-210, MGT-172) and the leases that still need a step (MGT-191) for a native staff role, in one
 * service transaction of the page: the same checks in the same order as companySigningsToday3, readInviteFailureTurns and
 * readLeaseSteps, which answer the other pages. A failure of one list does not touch the others. Without electronic
 * signing only the lease steps are read: a company that signs on paper needs them too.
 */
export async function readTodaySignings(input: Session, wantInvites: boolean, read: Read): Promise<TodaySignings> {
  const session = await guardEffectiveSession(input, "dash.view");
  const absent = { status: "fulfilled", value: off } as const;
  if (!management(session) || !consentCoversCurrent(session.consent ?? null)
    || ![session.sessionId, session.userId, session.orgId, session.liveOrgId].every(isUuid)) return { signings: absent, leaseSteps: absent, inviteFailures: absent };
  let admission: Admission;
  try {
    admission = await read(async client => (await client.query<Admission>(ADMISSION_SQL,
      [session.sessionId, session.userId, session.orgId, session.liveOrgId, session.environment, session.kind, session.role])).rows[0]);
  } catch (reason) {
    const failed = { status: "rejected", reason } as const;
    return { signings: esignEnabled() ? failed : absent, leaseSteps: failed, inviteFailures: wantInvites && esignEnabled() ? failed : absent };
  }
  const signs = esignEnabled() && admission.esign;
  const invited = wantInvites && !session.needsSandbox && admission.room_invite && admission.caller && signs;
  const named = await settle(async () => {
    if (!admission.live || admission.member?.role !== session.role || admission.member.paused
      || !await brandV3ReadForOrg(session.orgId, undefined, async () => admission)) return false;
    // Last, and on its own: a refusal here is not about the failed invitations.
    await read(client => client.query(SIGNING_AUTHORIZE_SQL, [session.orgId, session.userId, session.sessionId]));
    return true;
  });
  const allowed = named.status === "fulfilled" && named.value === true, signable = allowed && signs, steppable = allowed && admission.caller && !session.needsSandbox;
  const lists = (signings: boolean, invites: boolean, steps: boolean) => read(async client =>
    (await client.query<Lists>(LISTS_SQL, [session.orgId, session.userId, signings, invites, steps])).rows[0]);
  // All in one statement; only when that fails is each asked alone, so that one failure costs one list.
  const together = [signable, invited, steppable].filter(Boolean).length > 1 ? await lists(signable, invited, steppable).catch(() => null) : null;
  return {
    signings: !signs ? absent : named.status === "rejected" ? named : !signable ? absent
      : await settle(async () => ({ state: "ready" as const, rows: (together ?? await lists(true, false, false)).signings! })),
    leaseSteps: named.status === "rejected" ? named : !steppable ? absent
      : await settle(async () => ({ state: "ready" as const, rows: (together ?? await lists(false, false, true)).steps! })),
    inviteFailures: !invited ? absent : await settle(async () => ({ state: "ready" as const,
      rows: (together ?? await lists(false, true, false)).invites!.map(row => inviteFailureTurn({ ...row, failedAt: new Date(row.failedAt) })) })),
  };
}
