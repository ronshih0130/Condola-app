import type { Client } from "pg";
import { assertCustomAuthorityOn } from "./b017-custom-role-governance";
import { esignEnabled, esignOrgSql } from "./esign/access";
import { paperContractEnabled } from "./paper-contract-v3";
import type { Session } from "./types";

/**
 * OWN-39: the lease of a space that comes next, for the owner readers of 我的物件 (B-092). Two states:
 * `waiting`: this owner has signed the open online signing and somebody else hasn't; `signed`: everybody has signed
 * online, or the paper copy is recorded, and the lease starts after today on the property's date.
 * Each kind of copy counts only while its own switch is on for the company: online signing, or the paper contract.
 * Anything else is no next lease: this owner still has to sign (the 首頁 card says so), the company signs instead of the
 * owner, a signing that was voided, declined or has expired, a cancelled lease.
 */
export type NextLease = {
  leaseId: string; state: "waiting" | "signed";
  /** Who still has to sign. A name only for exactly one tenant and with the company's name switch on; `others`: also another owner. */
  waitingFor: { who: "tenant"; name: string | null } | { who: "others" } | null;
  /** The space's running lease itself: it began while its signing is still open. */
  current: boolean;
  tenant: string | null; startDate: string; endDate: string | null; rentMinor: string; currency: string;
  /** Filled by the unit page: the signed copy, once everybody has signed. */
  files?: { href: string; name: string | null }[];
};
export const spaceKey = (unitId: string, roomId: string | null) => `${unitId}:${roomId ?? ""}`;

/** The owner of a property is each person with a current ownership row, on the organization's date (PR-015), as in
 * app.b092_owner_units. $1 organization, $2 the reader, $3 one unit or null, $4 live organization, $5 environment, $6 session,
 * $7 and $8 this server's own switch for online signing and for the paper contract. */
const NEXT_LEASES_SQL = `WITH org AS (
  SELECT o.id, (clock_timestamp() AT TIME ZONE o.timezone)::date AS today,
    o.settings->'show_tenant_name' IS DISTINCT FROM 'false'::jsonb AS show_name,
    $7::boolean AND EXISTS (${esignOrgSql("$1", "$5", "$4")}) AS online
  FROM organizations o WHERE o.id=$1
), owned AS MATERIALIZED (
  SELECT DISTINCT p.id, (clock_timestamp() AT TIME ZONE p.timezone)::date AS today, org.show_name, org.online
  FROM org JOIN properties p ON p.org_id=org.id AND p.archived_at IS NULL
  JOIN property_owners po ON po.org_id=p.org_id AND po.property_id=p.id
  JOIN contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
  WHERE c.user_id=$2 AND c.is_owner AND c.archived_at IS NULL
    AND po.effective_from <= org.today AND (po.effective_to IS NULL OR po.effective_to > org.today)
), upcoming AS MATERIALIZED (
  SELECT l.id, l.unit_id, l.target_room_id AS room_id, l.start_date, l.end_date, l.rent_amount_minor AS rent, l.currency::text AS currency,
    o.show_name, o.online, l.status='pending_signature' AND l.start_date <= o.today AS current,
    l.status IN ('active','pending_signature') AND l.start_date > o.today AND CASE
      WHEN o.online AND l.esign_status='fully_signed' AND EXISTS (SELECT 1 FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id
        WHERE ec.org_id=l.org_id AND ec.lease_id=l.id AND v.status IN ('fully_signed','superseded')) THEN true
      WHEN $8::boolean AND l.esign_status::text IN ('fully_signed','imported') THEN (
        -- The paper gateway answers without a contract while the company's paper switch is off.
        SELECT coalesce(jsonb_typeof(x.view->'contract')='object', false) OR coalesce(x.view->'legacy', '[]'::jsonb) <> '[]'::jsonb
        FROM (SELECT app.b001s3b_paper_view($1,$4,$5,$6,'owner',l.id) AS view) x)
      ELSE false END AS signed
  FROM owned o JOIN leases l ON l.org_id=$1 AND l.property_id=o.id
  WHERE l.status IN ('draft','active','pending_signature') AND NOT (l.status='active' AND l.start_date <= o.today)
    AND ($3::uuid IS NULL OR l.unit_id=$3)
), states AS (
  SELECT u.*, w.tenants, w.others, w.contact
  FROM upcoming u
  LEFT JOIN LATERAL (
    -- The latest version of the lease, before looking at who signs (as signerLeaseVersion).
    SELECT v.* FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id
    WHERE ec.org_id=$1 AND ec.lease_id=u.id ORDER BY v.created_at DESC, v.id DESC LIMIT 1
  ) v ON NOT u.signed
  LEFT JOIN LATERAL (
    SELECT count(*) FILTER (WHERE x.role='tenant') AS tenants, count(*) FILTER (WHERE x.role<>'tenant') AS others, min(x.contact) AS contact
    FROM (
      SELECT s->>'role' AS role, s->>'contactId' AS contact FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.state->'signers')='array' THEN v.state->'signers' ELSE '[]'::jsonb END) s WHERE s->>'status'<>'completed'
      UNION ALL
      SELECT p->>'role', p->>'contactId' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.state->'pendingSigners')='array' THEN v.state->'pendingSigners' ELSE '[]'::jsonb END) p
    ) x
    WHERE u.online AND v.state->>'v3'='true' AND v.status IN ('sent','partially_signed') AND v.sign_by > clock_timestamp()
      AND coalesce(v.state->'halted','null'::jsonb)='null'::jsonb
      AND EXISTS (SELECT 1 FROM esign_signers s WHERE s.version_id=v.id AND s.id=$2 AND s.party_role='owner' AND s.signed_at IS NOT NULL)
  ) w ON true
)
SELECT DISTINCT ON (s.unit_id, s.room_id) s.unit_id::text AS "unitId", s.room_id::text AS "roomId", s.id::text AS "leaseId",
  s.signed, s.current AND NOT s.signed AS current, s.tenants::int AS tenants, s.others::int AS others,
  s.start_date::text AS "startDate", s.end_date::text AS "endDate", s.rent::text AS "rentMinor", s.currency,
  CASE WHEN s.show_name THEN (SELECT c.display_name FROM lease_parties lp JOIN contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
    WHERE lp.org_id=$1 AND lp.lease_id=s.id AND lp.role='primary' ORDER BY c.id LIMIT 1) END AS tenant,
  CASE WHEN s.show_name AND s.tenants=1 THEN (SELECT c.display_name FROM contacts c WHERE c.org_id=$1 AND c.id::text=s.contact) END AS missing
FROM states s WHERE s.signed OR s.tenants + s.others > 0
ORDER BY s.unit_id, s.room_id, s.signed DESC, s.start_date, s.id`;

type Row = Omit<NextLease, "state" | "waitingFor" | "files"> & { unitId: string; roomId: string | null; signed: boolean; tenants: number; others: number; missing: string | null };

/** Runs inside the owner reader's own transaction, after its gateway has admitted the session. Only an owner session reads. */
export async function nextLeases(client: Client, session: Session, unitId: string | null = null): Promise<Map<string, NextLease>> {
  if (session.kind !== "owner") return new Map();
  await assertCustomAuthorityOn(client, session, null);
  const { rows } = await client.query<Row>(NEXT_LEASES_SQL,
    [session.orgId, session.userId, unitId, session.liveOrgId, session.environment, session.sessionId, esignEnabled(), paperContractEnabled()]);
  return new Map(rows.map(r => [spaceKey(r.unitId, r.roomId), {
    leaseId: r.leaseId, state: r.signed ? "signed" as const : "waiting" as const,
    waitingFor: r.signed ? null : r.others > 0 ? { who: "others" as const } : { who: "tenant" as const, name: r.missing },
    current: r.current, tenant: r.tenant, startDate: r.startDate, endDate: r.endDate, rentMinor: r.rentMinor, currency: r.currency,
  }]));
}
