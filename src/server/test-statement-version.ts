import type { Client } from "pg";
import { buildSnapshot } from "./owner-net-ledger-rules";
import { disposableDbUrl } from "./test-disposable-db";

/** MGT-27: notification-only fixtures still fire the real version trigger.
 * Supply the matching empty monetary detail before the deferred check. */
export async function insertTestStatementVersion(db: Client, org: string, statement: string, actor: string, no = 2) {
  disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
  const parent = (await db.query(`SELECT currency,period_start::text,period_end::text FROM public.owner_statements
    WHERE org_id=$1 AND id=$2`, [org,statement])).rows[0];
  const zero = BigInt(0);
  const snapshot = buildSnapshot({ opening: zero, companyRent: zero, directRent: zero, otherIncome: zero,
    managementFee: zero, expenses: zero, payouts: zero, prepayDraws: zero },
  { currency: parent.currency, periodStart: parent.period_start, periodEnd: parent.period_end,
    statementId: statement, calculationFingerprint: "fixture", calculationPolicy: "calc-s3-v1" });
  await db.query("BEGIN");
  try {
    const { rows: [v] } = await db.query<{ id: string }>(`INSERT INTO app.b014_statement_versions
      (org_id,statement_id,version_no,request_id,reason,actor_user_id,snapshot,closing_minor,fingerprint)
      VALUES($1,$2,$3,gen_random_uuid(),'Synthetic correction',$4,$5,0,$6) RETURNING id`,
    [org,statement,no,actor,JSON.stringify(snapshot),snapshot.fingerprint]);
    await insertTestEmptyDetail(db,v.id);
    await db.query("COMMIT");
    return v.id;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

export async function insertTestEmptyDetail(db: Client, version: string) {
  disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
  await db.query(`INSERT INTO app.owner_statement_details(org_id,statement_id,version_id,detail)
    SELECT v.org_id,v.statement_id,v.id,jsonb_build_object('snapshot',v.snapshot,'owner_contact_id',s.owner_contact_id,
      'properties',ARRAY(SELECT DISTINCT l.property_id FROM public.owner_statement_lines l
         WHERE l.org_id=s.org_id AND l.statement_id=s.id AND l.property_id IS NOT NULL),
      'previous',jsonb_build_object('closing_balance_minor',v.snapshot->>'opening_minor'),
      'lines','[]'::jsonb,'receipts','[]'::jsonb,'deposits','[]'::jsonb,'deposit','0','transfers','[]'::jsonb)
    FROM app.b014_statement_versions v JOIN public.owner_statements s ON s.org_id=v.org_id AND s.id=v.statement_id
    WHERE v.id=$1`,[version]);
}
