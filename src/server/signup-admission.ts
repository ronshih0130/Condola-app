import type { Client } from "pg";
import { query } from "./db";
import { signupFlagValue, maskSignupEmail } from "./signup-v3-policy";

export const SIGNUP_ENTRY_CHECKED = Symbol("server signup entry checked");

export async function brandV3SignupEnabled(client?: Pick<Client, "query">): Promise<boolean> {
  try {
    const result = client ? await client.query("SELECT value FROM public.platform_settings WHERE key='brand_v3_signup'")
      : await query<{ value: unknown }>("SELECT value FROM public.platform_settings WHERE key='brand_v3_signup'");
    return signupFlagValue(result.rows[0]?.value);
  } catch { return false; }
}

/** Worker-first deploy: absent table is legacy, other failures cannot authorize writes. */
export async function signupCohort(userId: string, client?: Pick<Client, "query">, schemaKnown = false) {
  try {
    if (client && !schemaKnown) {
      const ready = await client.query("SELECT to_regclass('app.b005_signup_cohorts') AS relation");
      if (!ready.rows[0]?.relation) return undefined;
    }
    const sql = "SELECT live_org_id::text FROM app.b005_signup_cohorts WHERE user_id=$1";
    const result = client ? await client.query(sql, [userId]) : await query<{ live_org_id: string | null }>(sql, [userId]);
    return result.rows[0] as { live_org_id: string | null } | undefined;
  } catch (error) {
    if (!client && (error as { code?: string }).code === "42P01") return undefined;
    throw error;
  }
}

export async function lockSignupUser(client: Client, userId: string) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('b005/signup-user/'||$1::uuid::text,0))", [userId]);
}

/** Call only after password proof, inside the same transaction as enrollment/creation. */
export async function guardSignupUser(client: Client, userId: string, v3: boolean, enroll = false) {
  await lockSignupUser(client, userId);
  // One transaction flag recheck, including schema presence for Worker-first deployment.
  const ready = await client.query("SELECT (SELECT value FROM public.platform_settings WHERE key='brand_v3_signup') AS value,to_regclass('app.b005_signup_cohorts') AS relation");
  if (signupFlagValue(ready.rows[0]?.value) !== v3) throw new Error("signup lane unavailable");
  const cohort = ready.rows[0]?.relation ? await signupCohort(userId, client, true) : undefined;
  const members = await client.query<{ org_id: string }>(`SELECT m.org_id::text FROM public.org_members m
    JOIN public.organizations o ON o.id=m.org_id WHERE m.user_id=$1 AND m.status='active' AND o.environment='live'`, [userId]);
  if (!v3 && cohort) throw new Error("signup lane unavailable");
  if (v3 && !ready.rows[0]?.relation) throw new Error("signup schema unavailable");
  if (members.rows.length && !(v3 && cohort?.live_org_id && members.rows.every(m => m.org_id === cohort.live_org_id))) throw new Error("existing membership");
  if (v3 && !cohort) {
    if (!enroll) throw new Error("signup cohort required");
    await client.query("INSERT INTO app.b005_signup_cohorts(user_id) VALUES($1)", [userId]);
  }
  return cohort?.live_org_id ?? null;
}

/** Auth/status-only. Caller supplies verified session user, never a posted user or org. */
export async function readOwnSignupAdmission(userId: string, selectedOrg: string | null = null) {
  try {
    const result = await query<{ name: string; email: string; status: "pending" | "enabled" }>(`SELECT o.name,u.email,o.signup_admission_state AS status
      FROM app.b005_signup_cohorts c JOIN app.b005_firm_admissions a ON a.org_id=c.live_org_id AND a.signup_user_id=c.user_id
      JOIN public.organizations o ON o.id=c.live_org_id
      JOIN public.org_members m ON m.org_id=o.id AND m.user_id=c.user_id AND m.status='active'
      JOIN auth.users u ON u.id=c.user_id
      WHERE c.user_id=$1 AND ($2::uuid IS NULL OR o.id=$2) AND o.signup_admission_state IS NOT NULL`, [userId, selectedOrg]);
    const row = result.rows[0];
    return row ? { name: row.name, email: maskSignupEmail(row.email), status: row.status } : null;
  } catch { return null; }
}

/** Acquisition-only prerequisite; never queried by legacy membership resolution. */
export async function signupSchemaReady(): Promise<boolean> {
  try {
    const result=await query<{ready:boolean}>(`SELECT to_regclass('app.b005_signup_cohorts') IS NOT NULL
      AND to_regclass('app.b005_firm_admissions') IS NOT NULL
      AND to_regprocedure('app.b005_enable_firm(uuid,uuid,text,text,text,text,boolean)') IS NOT NULL
      AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.organizations'::regclass
        AND attname='signup_admission_state' AND NOT attisdropped) AS ready`);
    return result.rows[0]?.ready===true;
  } catch {return false;}
}
