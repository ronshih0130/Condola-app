import type { Client } from "pg";
import { guardEffectiveSession } from "../b017-custom-role-governance";
import { brandV3ReadForOrg } from "../brand-v3";
import { consentCoversCurrent } from "../consent";
import { FlowError } from "../errors";
import { roomInviteFlagSql } from "../portal-tenant-gate";
import { CURRENT_CALLER_SQL } from "../record-archive-caller";
import { isUuid } from "../repair-rules";
import type { Session } from "../types";
import { esignEnabled, esignOrgSql, management } from "./access";
import { inviteFailuresSql, inviteFailureTurn, type InviteFailureTurns } from "./create-signing-state";
import { COMPANY_ASSIGNMENTS_SQL, liveSessionSql, SIGNING_AUTHORIZE_SQL, signingMemberSql, type CompanyAssignmentRow } from "./v3";

/** `limited`: the statement sets the transaction's limits and company itself. */
type Read = <T>(work: (client: Client) => Promise<T>, limited?: boolean) => Promise<T>;
type Signings = { state: "ready"; rows: CompanyAssignmentRow[] } | { state: "off" };
type Admission = { esign: boolean; live: boolean; caller: boolean; room_invite: boolean; member: { role: string; paused: boolean } | null; v2: unknown; v3: unknown };
export type TodaySignings = { signings: PromiseSettledResult<Signings>; inviteFailures: PromiseSettledResult<InviteFailureTurns> };

/** The checks of companySigningsToday3 and readInviteFailureTurns, each its own reader's text, answered together.
 * $1 session, $2 user, $3 org, $4 live org, $5 environment, $6 kind, $7 role. */
const ADMISSION_SQL = `SELECT EXISTS (${esignOrgSql("$3", "$5", "$4")}) AS esign,
  EXISTS (${liveSessionSql("$1", "$2")}) AS live,
  EXISTS (${CURRENT_CALLER_SQL}) AS caller,
  ${roomInviteFlagSql("$3::uuid")} AS room_invite,
  (SELECT to_jsonb(m) FROM (${signingMemberSql("$3", "$2")}) m) AS member,
  (SELECT feature_flags->'brand_v2' FROM organizations WHERE id=$3) AS v2,
  (SELECT feature_flags->'brand_v3' FROM organizations WHERE id=$3) AS v3,
  set_config('statement_timeout', '2s', true), set_config('lock_timeout', '1s', true),
  set_config('app.active_org_id', $3::text, true), set_config('app.env', $5::text, true)`;
/** $1 org, $2 the viewer, $3 and $4 which lists are asked. */
const LISTS_SQL = `SELECT
  CASE WHEN $3::boolean THEN (SELECT coalesce(jsonb_agg(to_jsonb(a)), '[]'::jsonb) FROM (${COMPANY_ASSIGNMENTS_SQL}) a) END AS signings,
  CASE WHEN $4::boolean THEN (SELECT coalesce(jsonb_agg(to_jsonb(d)), '[]'::jsonb) FROM (${inviteFailuresSql()}) d) END AS invites`;
type Lists = { signings: CompanyAssignmentRow[] | null; invites: { invitationId: string; leaseId: string; name: string; failedAt: string }[] | null };

const off = { state: "off" } as const;
/** The readers' own rule: refused or not found is an absent list, anything else is a failure. */
const refused = (error: unknown) => error instanceof FlowError && ["errors.forbidden", "errors.notFound"].includes(error.key);
async function settle<T>(read: () => Promise<T>): Promise<PromiseSettledResult<T | typeof off>> {
  try { return { status: "fulfilled", value: await read() }; }
  catch (reason) { return refused(reason) ? { status: "fulfilled", value: off } : { status: "rejected", reason }; }
}

/**
 * 今天's two signing sources (MGT-158-AC6, MGT-172) for a native staff role, in one service transaction of the page: the same checks in the same order as companySigningsToday3 and readInviteFailureTurns, which answer the
 * other pages. A failure of one list does not touch the other.
 */
export async function readTodaySignings(input: Session, wantInvites: boolean, read: Read): Promise<TodaySignings> {
  const session = await guardEffectiveSession(input, "dash.view");
  const absent = { status: "fulfilled", value: off } as const;
  if (!management(session) || !esignEnabled() || !consentCoversCurrent(session.consent ?? null)
    || ![session.sessionId, session.userId, session.orgId, session.liveOrgId].every(isUuid)) return { signings: absent, inviteFailures: absent };
  let admission: Admission;
  try {
    admission = await read(async client => (await client.query<Admission>(ADMISSION_SQL,
      [session.sessionId, session.userId, session.orgId, session.liveOrgId, session.environment, session.kind, session.role])).rows[0], true);
  } catch (reason) {
    const failed = { status: "rejected", reason } as const;
    return { signings: failed, inviteFailures: wantInvites ? failed : absent };
  }
  const invited = wantInvites && !session.needsSandbox && admission.room_invite && admission.caller && admission.esign;
  const named = await settle(async () => {
    if (!admission.esign || !admission.live || admission.member?.role !== session.role || admission.member.paused
      || !await brandV3ReadForOrg(session.orgId, undefined, async () => admission)) return false;
    // Last, and on its own: a refusal here is about signing only.
    await read(client => client.query(SIGNING_AUTHORIZE_SQL, [session.orgId, session.userId, session.sessionId]));
    return true;
  });
  const signable = named.status === "fulfilled" && named.value === true;
  const lists = (signings: boolean, invites: boolean) => read(async client =>
    (await client.query<Lists>(LISTS_SQL, [session.orgId, session.userId, signings, invites])).rows[0]);
  const both = signable && invited ? await lists(true, true).catch(() => null) : null;
  return {
    signings: named.status === "rejected" ? named : !signable ? absent
      : await settle(async () => ({ state: "ready" as const, rows: (both ?? await lists(true, false)).signings! })),
    inviteFailures: !invited ? absent : await settle(async () => ({ state: "ready" as const,
      rows: (both ?? await lists(false, true)).invites!.map(row => inviteFailureTurn({ ...row, failedAt: new Date(row.failedAt) })) })),
  };
}
