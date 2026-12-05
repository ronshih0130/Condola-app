import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const sql = readFileSync('supabase/migrations/20261205120000_b135b_custodian_settings.sql', 'utf8');

test('B-135(b): constrained org-scoped append-only versions and lookup indexes', () => {
  for (const [kind, field, target] of [
    ['owner', 'owner_contact_id', 'contacts'],
    ['property', 'property_id', 'properties'],
  ]) {
    const table = `app.b135_${kind}_custodian_versions`;
    const definition = sql.split(`CREATE TABLE ${table} (`)[1].split('\n);')[0];
    assert.match(definition, /id uuid PRIMARY KEY DEFAULT gen_random_uuid\(\)/);
    assert.match(definition, /effective_at timestamptz NOT NULL DEFAULT now\(\)/);
    assert.match(definition, /created_at timestamptz NOT NULL DEFAULT now\(\)/);
    assert.match(definition, /UNIQUE \(org_id, request_id\)/);
    assert.ok(definition.includes(`FOREIGN KEY (org_id, ${field}) REFERENCES public.${target}(org_id, id)`));
    assert.ok(definition.includes(`custodian text${kind === 'owner' ? ' NOT NULL' : ''} CHECK (custodian IN ('owner','company'))`));
    assert.ok(sql.includes(`BEFORE UPDATE OR DELETE ON ${table}`));
    assert.ok(sql.includes(`BEFORE TRUNCATE ON ${table}`));
    assert.ok(sql.includes(`(org_id, ${field}, effective_at DESC, created_at DESC, id DESC)`));
  }
  assert.match(sql, /RAISE EXCEPTION 'Custodian history is append-only' USING ERRCODE='23514'/);
});

test('B-135(b): resolver takes latest property first, then exactly one primary owner, then missing', () => {
  const resolver = sql.split('CREATE FUNCTION app.b135_resolve_custodian')[1].split('END $$;')[0];
  assert.match(resolver, /STABLE SET search_path=pg_catalog,pg_temp/);
  assert.equal((resolver.match(/v\.effective_at<=p_at/g) ?? []).length, 2);
  assert.equal((resolver.match(/ORDER BY v\.effective_at DESC, v\.created_at DESC, v\.id DESC LIMIT 1/g) ?? []).length, 2);
  assert.match(resolver, /IF v_property\.custodian IS NOT NULL THEN\s+RETURN QUERY SELECT v_property\.custodian,'property'::text,v_property\.id;\s+RETURN;/);
  assert.match(resolver, /po\.is_primary=true/);
  assert.match(resolver, /po\.effective_from<=/);
  assert.match(resolver, /po\.effective_to IS NULL OR po\.effective_to>/);
  assert.match(resolver, /IF cardinality\(v_primary\)=1 THEN/);
  assert.ok(resolver.indexOf("'property'::text") < resolver.indexOf('FROM public.property_owners'));
  assert.match(resolver, /RETURN QUERY SELECT v_owner\.custodian,'owner'::text,v_owner\.id/);
  assert.match(resolver, /RETURN QUERY SELECT NULL::text,'missing'::text,NULL::uuid/);
  assert.doesNotMatch(resolver, /coalesce\s*\(|DEFAULT\s+'owner'|SELECT\s+'owner'/i);
});

test('B-135(b): writers use conflict-safe insert followed by null-safe payload comparison', () => {
  for (const kind of ['owner', 'property']) {
    const writer = sql.split(`CREATE FUNCTION app.b135_${kind}_custodian_record`)[1].split('END $$;')[0];
    assert.match(writer, /ON CONFLICT \(org_id,request_id\) DO NOTHING RETURNING \* INTO v_row/);
    assert.match(writer, /SELECT \* INTO STRICT v_row/);
    assert.match(writer, /v_row\.custodian IS DISTINCT FROM p_custodian/);
    assert.match(writer, /v_row\.recorded_by IS DISTINCT FROM p_actor/);
    assert.match(writer, /'replayed',true/);
  }
  assert.match(sql, /GRANT EXECUTE ON FUNCTION app\.b135b_set_custodian\(uuid,uuid,text,uuid,uuid,text,uuid,text\), app\.b135b_read_custodian\(uuid,uuid,text,uuid,text,uuid\) TO service_role;\nCOMMIT;\s*$/);
  assert.match(sql, /REVOKE ALL ON TABLE app\.b135_owner_custodian_versions, app\.b135_property_custodian_versions FROM PUBLIC, anon, authenticated, service_role;/);
  assert.match(sql, /IF v_role IS DISTINCT FROM 'admin' THEN RAISE EXCEPTION 'errors\.forbidden'/);
  assert.match(sql, /feature_flags->'b135b_custodian_settings'='true'::jsonb/);
  assert.match(sql, /public\.b017_authorize\(p_org,v_actor,p_session,'settings\.edit',false\)/);
});
