import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, ORG2_ID } from "./ids";
import { asApiRole } from "./esign/line-source-guard.test";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const writes = ["line_drain_v3_rent","line_drain_handoff","line_settle_uncertain"];
const exposed = [...writes,"line_pending_readout","b120_line_authorized","b120_sent"];
const internal = ["line_pending_scope","line_pending_items","line_pending_ref","line_pending_apply","line_pending_audit"];
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
});
test.after(async () => {
  await db?.end();
  await clone?.cleanup();
});

test("Gate b PLT-55 catalog, default ACL removal, service-only RPCs and inaccessible helpers", async()=>{
  const rows=(await db.query(`SELECT p.proname,p.prosecdef,p.proconfig,
    p.proowner=(SELECT relowner FROM pg_class WHERE oid='public.organizations'::regclass) AS owned,
    ARRAY(SELECT a.grantee::regrole::text FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE a.grantee<>p.proowner) grants,
    has_function_privilege('service_role',p.oid,'EXECUTE') service,
    has_function_privilege('anon',p.oid,'EXECUTE') anon,has_function_privilege('authenticated',p.oid,'EXECUTE') auth
    FROM pg_proc p WHERE p.pronamespace='app'::regnamespace AND p.proname=ANY($1)`,[[...exposed,...internal]])).rows;
  assert.deepEqual(rows.map(r=>r.proname).sort(),[...exposed,...internal].sort());
  // scripts/check-function-privileges.sh also asserts the named postgres owner
  // on its hosted-default scratch schema. Local RLS uses the local schema owner.
  for (const r of rows) {
    const service=exposed.includes(r.proname);
    assert.ok(r.owned && r.proconfig.includes("search_path=pg_catalog, pg_temp"));
    assert.equal(r.prosecdef,service);
    assert.deepEqual([r.anon,r.auth,r.service,r.grants],[false,false,service,service?["service_role"]:[]]);
  }
  for(const role of ["anon","authenticated"] as const) {
    for(const fn of [...writes.map(w=>w+"(null,null,null)"),"line_pending_readout(null,null)",
      "b120_line_authorized(null,null,null,null)","b120_sent(null,null)"]) {
      await db.query("BEGIN");
      try {
        await asApiRole(db, role);
        await assert.rejects(db.query("SELECT * FROM app."+fn),{code:"42501"});
      } finally { await db.query("ROLLBACK"); }
    }
  }
});

test("Gate b no pin, wrong org, bad arrays and absent references fail closed",async()=>{
  for(const pin of ["",ORG2_ID,ORG_ID]) {
    await db.query("BEGIN");
    try {
      await asApiRole(db, "service_role");
      await db.query("SELECT set_config('app.active_org_id',$1,true)",[pin]);
      const bad=async(sql:string, args:unknown[], code:string)=>{
        await db.query("SAVEPOINT refusal");
        await assert.rejects(db.query(sql,args),{code});
        await db.query("ROLLBACK TO SAVEPOINT refusal");
      };
      if(pin!==ORG_ID) {
        await bad("SELECT app.line_pending_readout($1,now())",[ORG_ID],"42501");
        assert.equal((await db.query("SELECT app.b120_line_authorized($1,$2,$3,true) ok",
          [ORG_ID,randomUUID(),randomUUID()])).rows[0].ok,false);
      }
      for(const w of writes) {
        const call=`SELECT * FROM app.${w}($1,$2,now()-interval '10 minutes',$3)`;
        if(pin!==ORG_ID) await bad(call,[ORG_ID,randomUUID(),null],"42501");
        else {
          const ref="sha256/"+"f".repeat(64);
          for(const list of [[],[null],[ref,ref],["bad"],[[ref]],Array(101).fill(ref)]) {
            await bad(call,[ORG_ID,randomUUID(),list],"22023");
          }
          assert.equal((await db.query(call,[ORG_ID,randomUUID(),[ref]])).rows[0].result,"not_found");
        }
      }
    } finally { await db.query("ROLLBACK"); }
  }
});

test("PLT-55 every apply checks the global send gate and brand before looking up a claim", async () => {
  for (const enabled of [true, "false", null, false]) {
    await db.query("BEGIN");
    try {
      await db.query("UPDATE public.organizations SET feature_flags=feature_flags-'brand_v3' WHERE id=$1", [ORG_ID]);
      await db.query("UPDATE public.platform_settings SET key='fixture-old-gate' WHERE key='line_push'");
      if (enabled !== null) await db.query(`INSERT INTO public.platform_settings(key,value,updated_at)
        VALUES('line_push',$1,now()-interval '20 minutes')`, [JSON.stringify({ enabled })]);
      await asApiRole(db, "service_role");
      await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
      for (const op of writes) {
        await db.query("SAVEPOINT gate");
        await assert.rejects(db.query(`SELECT * FROM app.${op}($1,$2,now()-interval '7 minutes',$3,false,$4)`,
          [ORG_ID,randomUUID(),["sha256/"+"f".repeat(64)],"a".repeat(64)]), { code: enabled === false ? "42501" : "55000" });
        await db.query("ROLLBACK TO SAVEPOINT gate");
      }
    } finally { await db.query("ROLLBACK"); }
  }
});

test("PLT-55 H3 preflight aborts on a changed or missing predecessor",async()=>{
  const sql=readFileSync("supabase/migrations/20261231235000_line_pending_drain.sql","utf8");
  const check=sql.match(/DO \$preflight\$[\s\S]+?END \$preflight\$;/)![0];
  for(const missing of [false,true]) {
    await db.query("BEGIN");
    try {
      if(missing) await db.query("ALTER FUNCTION app.b120_sent(uuid,uuid) RENAME TO fixture_original_sent");
      await assert.rejects(db.query(check),{code:"23514"});
    } finally { await db.query("ROLLBACK"); }
  }
});
