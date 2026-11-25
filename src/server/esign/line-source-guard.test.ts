import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import type { Client } from "pg";

const SELF="src/server/esign/line-source-guard.test.ts";
const WRITER="src/server/esign/line-identity.ts";
export function prohibitedLineWriter(source: string, dedicated: boolean) {
  const flat=source.replace(/\\["']/g,"'").replace(/\/\*[\s\S]*?\*\//g," ");
  const role=/(?:set\s+(?:local\s+|session\s+)?role\s+["']?|set_config\s*\(\s*['"]role['"]\s*,\s*['"])b001s3line_writer\b/i;
  const call=/\b(?:select|perform|call)\s+(?:\*\s+from\s+)?(?:app\s*\.\s*)?b001s3line_(?:start|claim|record|outcome|consume|purge)\s*\(/i;
  return role.test(flat) || (!dedicated && call.test(flat));
}
function files(dir:string):string[]{return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(`${dir}/${e.name}`):[`${dir}/${e.name}`]);}
test("S3ALINE-AUTH-5-SOURCE-GUARD: src and scripts cannot assume writer or call writers outside dedicated e-sign LINE module",()=>{
  const violations= [...files('src'),...files('scripts')].filter(p=>p!==SELF && /\.(?:[cm]?[jt]sx?|sh|sql|py)$/.test(p))
    .filter(p=>prohibitedLineWriter(readFileSync(p,'utf8'),p===WRITER));
  assert.deepEqual(violations,[]);
});
test("S3ALINE-AUTH-5-SOURCE-GUARD catches role syntax and unauthorized writer calls",()=>{
  for(const sql of ['SET ROLE b001s3line_writer', 'set local role "b001s3line_writer"',"SELECT set_config('role', 'b001s3line_writer',true)"])
    assert.equal(prohibitedLineWriter(sql,true),true,sql);
  for(const name of ['start','claim','record','outcome','consume','purge'])
    assert.equal(prohibitedLineWriter(`SELECT app.b001s3line_${name}(`,false),true);
  assert.equal(prohibitedLineWriter('SELECT app.b001s3line_start(',true),false);
  assert.equal(prohibitedLineWriter('SET LOCAL ROLE service_role',false),false);
});
/** Attack command lives in the scanner's sole excluded file. Integration caller must
 * use SET SESSION AUTHORIZATION service_role: SET ROLE alone retains superuser session authority. */
export async function attemptWriterRole(c: Client) { await c.query('SET LOCAL ROLE b001s3line_writer'); }
