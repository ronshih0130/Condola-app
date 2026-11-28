/** MGT-161: owner-only operational tool. JSON on stdin; no credentials or PII in argv. */
import { withClient } from "../src/server/db";
import { readFileSync } from "node:fs";
async function main() {
  const input=JSON.parse(readFileSync(0,"utf8")) as Record<string,unknown>;
  const keys=["orgId","requestId","reason","authorizationRef","ac7EvidenceRef","reviewedSha"] as const;
  for(const key of keys) if(typeof input[key]!=="string" || !input[key].trim()) throw new Error("required input missing");
  if(!/^[0-9a-f]{40}$/.test(String(input.reviewedSha))) throw new Error("reviewed SHA required");
  if("operation" in input) throw new Error("operation selector unsupported");
  const apply=process.argv.includes("--apply");
  const result=await withClient(async client=>{
    const enabled=await client.query<{receipt:unknown}>(
      "SELECT app.b005_enable_firm($1::uuid,$2::uuid,$3,$4,$5,$6,$7) AS receipt", [...keys.map(k=>input[k]),apply]);
    const readback=await client.query(`SELECT o.id::text AS "orgId",o.environment,
      o.signup_admission_state AS "storedAdmission",app.b056_member_paused(o.id,a.signup_user_id) AS "accessPaused"
      FROM public.organizations o JOIN app.b005_firm_admissions a ON a.org_id=$1
      WHERE o.id=$1 OR o.live_org_id=$1 ORDER BY o.environment`,[input.orgId]);
    return {receipt:enabled.rows[0].receipt,readback:readback.rows};
  });
  process.stdout.write(JSON.stringify(result)+"\n");
}
main().catch(()=>{process.stderr.write("Enable refused or failed; check protected input and owner connection.\n");process.exitCode=1;});
