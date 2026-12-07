import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { disposableDbUrl } from "../test-disposable-db";
import { ORG2_ID, USERS } from "../ids";

/** This fixture must never mutate the template database or a non-local database. */
async function assertTestClone(db: Client) {
  const target = disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
  const name = target.pathname.slice(1);
  if (!/^condola_test_[0-9a-f]{32}$/.test(name) || db.database !== name ||
      db.host !== target.hostname.replace(/^\[|\]$/g, "") || db.port !== Number(target.port)) {
    throw new Error("J3.2 fixtures require a disposable cloned test database");
  }
  const { rows } = await db.query("SELECT pg_catalog.current_database() AS name");
  if (rows[0]?.name !== name) throw new Error("J3.2 fixtures require a disposable cloned test database");
}

/** Test clone only: explicitly override readiness to exercise the ON-preflight refusals and later bill-audit gate. */
export async function setFullBillReadinessForTest(db: Client, ready: boolean, opts: { billAudit?: boolean } = {}) {
  await assertTestClone(db);
  const billAudit = opts.billAudit ?? ready;
  for (const [fn, on] of [["app.j32_mgt170_ready", ready], ["app.j32_bill_audit_ready", billAudit]] as const) {
    await db.query(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ SELECT ${on ? "true" : "false"} $$`);
  }
}

export async function enableFullBillForTest(db: Client, orgId: string, additionalOrgIds: readonly string[] = []) {
  await setFullBillReadinessForTest(db, true);
  const orgIds = [...new Set([orgId, ...additionalOrgIds])];
  for (const id of orgIds) {
    const actor = id === ORG2_ID ? USERS.coastAdmin : USERS.admin;
    // B-135b property override fixture, only for unresolved active leases.
    const properties = await db.query<{ id: string }>(`SELECT DISTINCT l.property_id::text id FROM leases l
      LEFT JOIN LATERAL app.b135_resolve_custodian(l.org_id,l.property_id,clock_timestamp()) r ON true
      WHERE l.org_id=$1 AND l.status='active' AND r.custodian IS NULL`, [id]);
    for (const { id: propertyId } of properties.rows) {
      await db.query(`INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id)
        VALUES($1,$2,'company',$3,$4)`, [id, propertyId, actor, randomUUID()]);
    }
  }
  // Keep all requested orgs on the same allowlist; deposit must be effective before full bill.
  for (const key of ["deposit_settlement", "full_bill_v1"]) {
    await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',to_jsonb($2::text[])) WHERE key=$1", [key, orgIds]);
    await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=ANY($1::uuid[])", [orgIds, key]);
  }
}

/** Finish unused synthetic registrations before tests whose intent is a successful OFF transition. */
export async function reconcileUnbilledElectricityForTest(db: Client, orgId: string) {
  await assertTestClone(db);
  const actor = orgId === ORG2_ID ? USERS.coastAdmin : USERS.admin;
  await db.query(`SELECT app.j32_electricity_withdraw(g.id,'released',$2)
    FROM app.j32_electricity_registrations g WHERE g.org_id=$1
    AND NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id=g.org_id AND il.allocation_line_id=g.allocation_line_id)
    AND NOT app.j32_allocation_deducted(g.org_id,g.allocation_line_id)
    AND NOT EXISTS (SELECT 1 FROM app.j32_electricity_withdrawals w WHERE w.org_id=g.org_id AND w.registration_id=g.id)`, [orgId, actor]);
}
