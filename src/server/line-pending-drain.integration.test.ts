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
const write = "(uuid,uuid,timestamptz,text[],boolean,text)";
const exposed = [...writes.map(w=>w+write),"line_pending_readout(uuid,timestamptz)",
  "b120_line_authorized(uuid,uuid,uuid,boolean)","b120_sent(uuid,uuid)"];
const internal = ["line_pending_scope(uuid,timestamptz)","line_pending_ref(uuid,text,uuid)","line_pending_items(uuid,timestamptz)",
  "line_pending_audit(uuid,uuid,text,text,text,text,text,text[],boolean)",
  "line_pending_apply(text,uuid,uuid,timestamptz,text[],boolean,text)"];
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

/** Exact signatures, owner, configuration and grants. The local owner is not
 * named postgres, so compare it with the owner of an existing table. */
async function assertCatalog() {
  const signatures=[...exposed,...internal];
  const rows=(await db.query(`SELECT s.signature,p.prosecdef,
    p.proowner=(SELECT relowner FROM pg_class WHERE oid='public.organizations'::regclass) owned,
    coalesce(p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'],false) pinned,
    ARRAY(SELECT a.grantee::regrole::text||CASE WHEN a.is_grantable THEN ' with grant option' ELSE '' END
      FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee<>p.proowner) grants,
    has_function_privilege('service_role',p.oid,'EXECUTE') service,
    has_function_privilege('anon',p.oid,'EXECUTE') anon,has_function_privilege('authenticated',p.oid,'EXECUTE') auth
    FROM unnest($1::text[]) WITH ORDINALITY s(signature,n) JOIN pg_proc p ON p.oid=('app.'||s.signature)::regprocedure
    ORDER BY s.n`,[signatures])).rows;
  assert.deepEqual(rows,signatures.map(signature=>{
    const service=exposed.includes(signature);
    return { signature,prosecdef:service,owned:true,pinned:true,grants:service?["service_role"]:[],service,anon:false,auth:false };
  }));
  const names=(await db.query(`SELECT proname FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname=ANY($1)`,
    [signatures.map(s=>s.split("(")[0])])).rows;
  assert.equal(names.length,signatures.length,"no other overload");
}

test("Gate b PLT-55 catalog, service-only RPCs and inaccessible helpers", async()=>{
  await assertCatalog();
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

// Hosted defaults can grant new app functions to the API roles, even internal
// helpers. Reapply the migration under such defaults and check its own cleanup.
test("Gate b PLT-55 the migration removes inherited API grants", async()=>{
  const read=(name:string)=>readFileSync("supabase/migrations/"+name,"utf8");
  const previous=(file:string,name:string)=>{
    const body=read(file).match(new RegExp(`CREATE (?:OR REPLACE )?FUNCTION app\\.${name}\\([\\s\\S]+?\\nEND \\$\\$;`));
    assert.ok(body,name);
    return body[0].replace(/^CREATE (OR REPLACE )?/,"CREATE OR REPLACE ");
  };
  const migration=read("20261231235625_line_pending_drain.sql");
  const body=migration.replace(/^BEGIN;$/m,"").replace(/^COMMIT;\s*$/m,"");
  assert.doesNotMatch(body,/^(BEGIN|COMMIT);/m);
  await db.query("BEGIN");
  try {
    await db.query(previous("20261124160000_b120_handoff_notifications.sql","b120_sent"));
    await db.query(previous("20261107000000_b033_line_shared_foundation.sql","b033_push_reserve"));
    const added=[...exposed,...internal].filter(s=>!s.startsWith("b120_sent("));
    await db.query("DROP FUNCTION "+added.map(s=>"app."+s).join(","));
    await db.query("ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role");
    await db.query("CREATE FUNCTION app.fixture_default_grant() RETURNS int LANGUAGE sql AS 'SELECT 1'");
    assert.equal((await db.query("SELECT has_function_privilege('anon','app.fixture_default_grant()','EXECUTE') ok")).rows[0].ok,true);
    await db.query(body);
    await assertCatalog();
  } finally { await db.query("ROLLBACK"); }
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
  const sql=readFileSync("supabase/migrations/20261231235625_line_pending_drain.sql","utf8");
  const check=sql.match(/DO \$preflight\$[\s\S]+?END \$preflight\$;/)![0];
  for(const missing of [false,true]) {
    await db.query("BEGIN");
    try {
      if(missing) await db.query("ALTER FUNCTION app.b120_sent(uuid,uuid) RENAME TO fixture_original_sent");
      await assert.rejects(db.query(check),{code:"23514"});
    } finally { await db.query("ROLLBACK"); }
  }
});
