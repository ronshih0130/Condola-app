#!/usr/bin/env bash
# Fail when anon can execute any function in schema public, or when
# authenticated can execute a public function that is not listed in
# supabase/rpc-allowlist.txt. The allowlist has one mode, authenticated.
# "@mode any" is rejected because it would allow anon.
#
# CI runs this after npm ci, with the workflow's Postgres service:
#   DATABASE_URL=postgres://condola:condola@127.0.0.1:5432/condola
#   bash scripts/check-function-privileges.sh
# Use an isolated local/CI PostgreSQL cluster: the Supabase stub may create
# missing cluster-wide API/test-owner roles, which DB cleanup does not remove.
# The script refuses any non-local host, creates a unique owned scratch database, and
# drops it on exit. It does not use the application database and it does not
# read .env.local.
#
# Hosted Supabase grants EXECUTE on new public functions to anon,
# authenticated, and service_role. The scratch database records that default
# before migrations so has_function_privilege sees the same grants a hosted
# CREATE FUNCTION receives. 20261030130000 then revokes those defaults.
set -euo pipefail
cd "$(dirname "$0")/.."

# Do not use ambient defaults or replace a shared fixed-name database.
python3 - <<'VALIDATE'
import os, sys
from urllib.parse import urlsplit
try:
    target = urlsplit(os.environ.get("DATABASE_URL", ""))
    valid = (os.environ.get("CONDOLA_RLS_DISPOSABLE") == "YES"
             and target.scheme in {"postgres", "postgresql"}
             and target.hostname in {"localhost", "127.0.0.1", "::1"}
             and target.port is not None and target.port > 0
             and len(target.path) > 1 and "/" not in target.path[1:]
             and not target.query and not target.fragment)
except ValueError:
    valid = False
if not valid:
    sys.stderr.write("Refusing a non-local or non-explicit disposable database.\n")
    sys.exit(2)
VALIDATE
export DATABASE_URL
scratch_name="condola_fn_priv_$(python3 -c 'import uuid; print(uuid.uuid4().hex)')"
export CONDOLA_FN_PRIV_DB="$scratch_name"
scratch_url="$(python3 - <<'URL'
import os
from urllib.parse import urlsplit, urlunsplit
url = urlsplit(os.environ["DATABASE_URL"])
print(urlunsplit(url._replace(path="/" + os.environ["CONDOLA_FN_PRIV_DB"])))
URL
)"
scan_path=$(mktemp "${TMPDIR:-/tmp}/condola-fn-priv.XXXXXX")
owned=no
cleanup() {
  saved_status=$?
  if [[ "$owned" = yes ]]; then
    if ! psql -X "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -c \
      "DROP DATABASE \"$scratch_name\";" >/dev/null 2>&1; then
      echo "Function privilege scratch cleanup failed; owned database retained." >&2
      saved_status=1
    fi
  fi
  rm -f "$scan_path"
  exit "$saved_status"
}
trap cleanup EXIT
psql -X "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -c \
  "CREATE DATABASE \"$scratch_name\";"
owned=yes

psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<'SQL'
DO $body$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    CREATE ROLE postgres NOLOGIN SUPERUSER;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN
    CREATE ROLE supabase_admin NOLOGIN SUPERUSER;
  END IF;
END
$body$;
SQL

# One session: stub (creates anon, authenticated, service_role), Supabase-like
# defaults, then every migration as postgres, the role that creates functions
# on the hosted project. The is_member revoke is applied later so the gate can
# print that function's grants before and after.
is_member_file="supabase/migrations/20261030140500_revoke_app_is_member_execute.sql"
{
  echo "SET client_min_messages TO warning;"
  echo "SET ROLE postgres;"
  echo "\\i supabase/stub/supabase_stub.sql"
  echo "RESET ROLE;"
  cat <<'SQL'
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
SQL
  echo "SET ROLE postgres;"
  for migration in supabase/migrations/*.sql; do
    # Applied below so the is_member table can show the grants before it.
    if [[ "$migration" == "$is_member_file" ]]; then
      continue
    fi
    printf '\\i %s\n' "$migration"
  done
} | psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q

# CALC-S1: history is private. Only the current-version reader is executable.
psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<'SQL'
DO $calc_s1$
DECLARE
  t regclass := 'app.owner_statement_offsets'::regclass;
  f regprocedure := 'app.current_owner_statement_offsets(uuid)'::regprocedure;
  r text;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=t) THEN
    RAISE EXCEPTION 'CALC-S1 RLS off';
  END IF;
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_table_privilege(r,t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_any_column_privilege(r,t,'SELECT,INSERT,UPDATE,REFERENCES')
       OR has_function_privilege(r,f,'EXECUTE') IS DISTINCT FROM (r='authenticated') THEN
      RAISE EXCEPTION 'CALC-S1 unexpected grants for %',r;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid=f AND prosecdef AND provolatile='s'
                   AND prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
                   AND proconfig @> ARRAY['search_path=pg_catalog, pg_temp']) THEN
    RAISE EXCEPTION 'CALC-S1 reader configuration';
  END IF;
END $calc_s1$;

DO $privacy_f$
DECLARE fn pg_proc%ROWTYPE;
BEGIN
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid = 'public.consents_append_only()'::regprocedure;
  IF fn.prosecdef OR fn.prorettype <> 'trigger'::regtype
     OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
     OR has_function_privilege('public', fn.oid, 'EXECUTE')
     OR has_function_privilege('anon', fn.oid, 'EXECUTE')
     OR has_function_privilege('authenticated', fn.oid, 'EXECUTE')
     OR has_function_privilege('service_role', fn.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Privacy F consent trigger ACL/config mismatch';
  END IF;
END $privacy_f$;

-- F03/F09: the private writer is not an RPC. No API role may mint a marker.
DO $f09$
DECLARE
  writer regprocedure := 'app.f09_minimize_id_audit(public.audit_log,uuid)'::regprocedure;
  markers regclass := 'app.f09_audit_minimizations'::regclass;
  audit_owner oid := (SELECT relowner FROM pg_class WHERE oid='public.audit_log'::regclass);
  r text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid=writer AND p.proowner=audit_owner
      AND p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']
      AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        WHERE a.grantee<>audit_owner))
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='app.id_photo_audit_immutable()'::regprocedure
       AND NOT prosecdef AND proconfig @> ARRAY['search_path=pg_catalog, pg_temp'])
     OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=markers AND relowner=audit_owner AND relrowsecurity) THEN
    RAISE EXCEPTION 'F03/F09 audit ownership, ACL or configuration mismatch';
  END IF;
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_function_privilege(r,writer,'EXECUTE')
       OR has_table_privilege(r,markers,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_any_column_privilege(r,markers,'SELECT,INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'F09 unexpected privilege for %',r;
    END IF;
  END LOOP;
END $f09$;

DO $stmt_v1b$
DECLARE
  t regclass := 'app.owner_statement_details'::regclass;
  reader regprocedure := 'app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure;
  f regprocedure;
  r text;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=t) THEN RAISE EXCEPTION 'STMT-V1b RLS off'; END IF;
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_table_privilege(r,t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_any_column_privilege(r,t,'SELECT,INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'STMT-V1b table grant for %',r;
    END IF;
    FOREACH f IN ARRAY ARRAY[reader,'app.check_statement_detail()'::regprocedure,'app.require_statement_detail()'::regprocedure] LOOP
      IF has_function_privilege(r,f,'EXECUTE') IS DISTINCT FROM (r='authenticated' AND f=reader)
         OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid=f AND prosecdef
           AND proconfig @> ARRAY['search_path=pg_catalog, pg_temp'] AND (f<>reader OR provolatile='s'))
         OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
           WHERE p.oid=f AND a.grantee=0 AND a.privilege_type='EXECUTE') THEN
        RAISE EXCEPTION 'STMT-V1b function ACL/config: % %',r,f;
      END IF;
    END LOOP;
  END LOOP;
END $stmt_v1b$;
SQL

# MGT-172: only scoped, service-only join projections; no public or portal execution.
psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<'SQL'
DO $mgt172$
DECLARE fn record; signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY['app.mgt172_contact_joined(uuid,uuid)','app.mgt172_unit_qr_joined(uuid,uuid)','app.mgt172_room_invitation_source(uuid,text,uuid)'] LOOP
    SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
    IF NOT fn.prosecdef OR NOT coalesce(fn.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'],false)
      OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
      OR has_function_privilege('anon',fn.oid,'EXECUTE')
      OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
      OR EXISTS (SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) acl
          WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') THEN
      RAISE EXCEPTION 'MGT-172 function ACL/config mismatch: %',signature;
    END IF;
  END LOOP;
END $mgt172$;
SQL

# MGT-174-AC2: replacement must preserve the B-005 authenticated-only ACL.
psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<'SQL'
DO $mgt172_resend$
DECLARE fn record;
BEGIN
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid='app.b005_resend_claim(uuid,uuid,uuid,integer)'::regprocedure;
  IF NOT fn.prosecdef OR NOT coalesce(fn.proconfig @> ARRAY['search_path=pg_catalog, public, app'],false)
    OR NOT has_function_privilege('authenticated',fn.oid,'EXECUTE')
    OR has_function_privilege('anon',fn.oid,'EXECUTE')
    OR has_function_privilege('service_role',fn.oid,'EXECUTE')
    OR EXISTS (SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) acl
        WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') THEN
    RAISE EXCEPTION 'MGT-174 resend claim ACL/config mismatch';
  END IF;
END $mgt172_resend$;
SQL

# PR-015 owner gateway ACL/config probe. The general scan below covers public;
# the two owner readers must retain service-only execution after CREATE OR REPLACE.
# Also check the unchanged decision function's existing ACL/config and 3s lock timeout.
# Reader authority uses the org-local date, same as the existing decision function.
psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<'SQL'
DO $p015_owner_gateways$
DECLARE signature text; fn record;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'app.b013_owner_pending(uuid,uuid,text,uuid)',
    'app.b013_owner_history(uuid,uuid,text,uuid,uuid)',
    'app.b013_decide_estimate(uuid,uuid,text,uuid,uuid,uuid,text,text,bytea)'
  ] LOOP
    SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
    IF NOT fn.prosecdef OR NOT coalesce(fn.proconfig @> ARRAY['search_path=pg_catalog, public, app, pg_temp'],false)
      OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
      OR has_function_privilege('anon',fn.oid,'EXECUTE')
      OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
      OR EXISTS (SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) acl
        WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') THEN
      RAISE EXCEPTION 'PR-015 owner gateway ACL/config mismatch: %',signature;
    END IF;
    IF fn.proname='b013_decide_estimate'
      AND NOT coalesce(fn.proconfig @> ARRAY['lock_timeout=3s'],false) THEN
      RAISE EXCEPTION 'PR-015 decision lock timeout missing: %',signature;
    END IF;
  END LOOP;
END $p015_owner_gateways$;
SQL

# PLT-34-AC4: private preference store and service-only configuration/discovery gateways.
psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<'SQL'
DO $one_liff$
DECLARE sig text; fn record;
BEGIN
 FOREACH sig IN ARRAY ARRAY['app.b033_liff_configure_unified(uuid,text)','app.b033_unified_enabled(uuid)','app.b033_liff_entry_config(uuid,text)','app.b033_liff_bound(uuid,text)','app.b033_liff_preference(uuid,text)','app.b033_liff_remember(text,uuid,uuid)','app.b033_liff_dismiss(text)'] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=sig::regprocedure;
  IF NOT fn.prosecdef OR NOT coalesce(fn.proconfig @> ARRAY['search_path=pg_catalog, public, app'],false)
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE') OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) acl WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE')
  THEN RAISE EXCEPTION 'one LIFF gateway ACL/config mismatch: %',sig; END IF;
 END LOOP;
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='app.b033_liff_preferences'::regclass)
  OR EXISTS(SELECT 1 FROM pg_policy WHERE polrelid='app.b033_liff_preferences'::regclass)
  OR has_table_privilege('anon','app.b033_liff_preferences','SELECT,INSERT,UPDATE,DELETE')
  OR has_table_privilege('authenticated','app.b033_liff_preferences','SELECT,INSERT,UPDATE,DELETE')
  OR has_table_privilege('service_role','app.b033_liff_preferences','SELECT,INSERT,UPDATE,DELETE')
 THEN RAISE EXCEPTION 'one LIFF preference RLS/ACL mismatch'; END IF;
END $one_liff$;
SQL

# B-104 service-only helper ACL/config probe (app is deliberately not RPC-exposed).
psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<'SQL'
-- B3b service-only gateway ACL/config probe, migration-owned VOLATILE readers.
DO $b3b_gateways$
DECLARE signature text; fn record;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b3_staff_repair_turns(uuid,uuid,text,uuid,uuid,uuid,text,jsonb,integer)',
  'app.b3_vendor_repair_turn(text)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B3b gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
END $b3b_gateways$;
-- B-093 service-only gateway ACL/config probe, migration-owned VOLATILE owner readers.
DO $b093_gateways$
DECLARE signature text; fn record;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b093_owner_decided(uuid,uuid,text,uuid,jsonb,integer)',
  'app.b093_owner_decided_ticket(uuid,uuid,text,uuid,uuid)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-093 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
END $b093_gateways$;
-- MF-3 / MGT-151 top-up gateway probe. B-011 S1b (20261123180000) closed these entry points: same definition, no application
-- EXECUTE at all (service_role included); the table keeps RLS and no application grants.
DO $mf3_topup$
DECLARE signature text; fn record; role_name text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.mf3_topup_record(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text)',
  'app.mf3_topup_view(uuid,uuid,text,uuid,text,uuid)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'MF-3 top-up gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='app.deposit_settlement_topups'::regclass) THEN
  RAISE EXCEPTION 'MF-3 top-up table RLS is off';
 END IF;
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_table_privilege(role_name,'app.deposit_settlement_topups','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
   RAISE EXCEPTION 'MF-3 top-up table grant to %',role_name;
  END IF;
 END LOOP;
END $mf3_topup$;
-- B-086 TEN-53 / MGT-156: all three tables are private and all entrypoints are service-only.
-- B-089 service-only notice/intent ACL and phase0 probe (TEN-57 AC6).
-- MGT-131-AC9: authenticated read projection; service-only write; helpers private.
DO $r34$ DECLARE t text; f record; BEGIN
 FOREACH t IN ARRAY ARRAY['handover_schedule_revisions','handover_schedule_receipts'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=('app.'||t)::regclass)
   OR has_table_privilege('anon','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
   OR has_table_privilege('authenticated','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
   OR has_table_privilege('service_role','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
  THEN RAISE EXCEPTION 'R34 private table privilege leaked: %',t; END IF;
 END LOOP;
 FOR f IN SELECT * FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'r34_%' LOOP
  IF f.proowner<>'postgres'::regrole OR NOT f.prosecdef
   OR NOT ('search_path=pg_catalog, pg_temp'=ANY(f.proconfig))
   OR has_function_privilege('anon',f.oid,'EXECUTE')
   OR has_function_privilege('authenticated',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname IN ('r34_admission','r34_read_handover_schedule'))
   OR has_function_privilege('service_role',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname='r34_save_handover_schedule')
  THEN RAISE EXCEPTION 'R34 function privilege: %',f.proname; END IF;
 END LOOP;
END $r34$;
DO $b071$ DECLARE t text; f record; BEGIN
 FOREACH t IN ARRAY ARRAY['lease_renewal_term_revisions','lease_renewal_receipts','lease_renewal_audit','b071_renewal_handoffs','b071_renewal_fact_closures'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=('app.'||t)::regclass)
   OR has_table_privilege('anon','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
   OR has_table_privilege('authenticated','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
   OR has_table_privilege('service_role','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
  THEN RAISE EXCEPTION 'B071 private table privilege leaked: %',t; END IF;
 END LOOP;
 FOR f IN SELECT * FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'b071_%' LOOP
  IF f.proowner<>'postgres'::regrole OR NOT f.prosecdef OR NOT ('search_path=pg_catalog, pg_temp'=ANY(f.proconfig))
   OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
   OR has_function_privilege('service_role',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname IN ('b071_admission','b071_read_renewal','b071_record_party_intent','b071_save_renewal_terms','b071_issue_handoff','b071_read_handoff','b071_prepare_create','b071_record_renewal_created'))
  THEN RAISE EXCEPTION 'B071 function privilege: %',f.proname; END IF;
 END LOOP;
END $b071$;
-- B-135(b) MGT-83-AC5: custodian history is private; only the admin command is executable, by service_role only.
DO $b135b$ DECLARE t text; f record; BEGIN
 FOREACH t IN ARRAY ARRAY['b135_owner_custodian_versions','b135_property_custodian_versions'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=('app.'||t)::regclass)
   OR has_table_privilege('anon','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
   OR has_table_privilege('authenticated','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
   OR has_table_privilege('service_role','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
  THEN RAISE EXCEPTION 'B135b private table privilege leaked: %',t; END IF;
 END LOOP;
 FOR f IN SELECT * FROM pg_proc WHERE pronamespace='app'::regnamespace AND (proname LIKE 'b135\_%' OR proname LIKE 'b135b\_%') LOOP
  IF NOT ('search_path=pg_catalog, pg_temp'=ANY(f.proconfig))
   OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
   OR has_function_privilege('service_role',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname IN ('b135b_set_custodian','b135b_read_custodian'))
   OR (f.proname LIKE 'b135b\_%' AND (f.proowner<>'postgres'::regrole OR NOT f.prosecdef))
  THEN RAISE EXCEPTION 'B135b function privilege: %',f.proname; END IF;
 END LOOP;
END $b135b$;
-- MGT-176 / Round 46: private history and change timestamp; narrow gateway and read-only flag/policy functions.
DO $m176$ DECLARE t text; f record; BEGIN
 FOREACH t IN ARRAY ARRAY['m176_selections','m176_lease_changes','m176_payment_attributions'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=('app.'||t)::regclass)
   OR has_table_privilege('anon','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
   OR has_table_privilege('authenticated','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
   OR has_table_privilege('service_role','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
  THEN RAISE EXCEPTION 'M176 private table privilege leaked: %',t; END IF;
 END LOOP;
 FOR f IN SELECT * FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'm176\_%' LOOP
  IF NOT ('search_path=pg_catalog, pg_temp'=ANY(f.proconfig))
   OR has_function_privilege('anon',f.oid,'EXECUTE')
   OR has_function_privilege('authenticated',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname='m176_bank_row_allowed')
   OR has_function_privilege('service_role',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname IN ('m176_enabled','m176_gateway'))
  THEN RAISE EXCEPTION 'M176 function privilege: %',f.proname; END IF;
 END LOOP;
END $m176$;
-- B-074 A3 MGT-143-AC3: photo-repair request receipts are private; the two receipt functions run only inside the
-- staff createTicket transaction (authenticated and service_role), owned by postgres, SECURITY DEFINER, pinned search_path.
DO $b074photo$ DECLARE f record; n int := 0; BEGIN
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='app.b074_photo_repair_requests'::regclass)
  OR has_table_privilege('anon','app.b074_photo_repair_requests','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
  OR has_table_privilege('authenticated','app.b074_photo_repair_requests','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
  OR has_table_privilege('service_role','app.b074_photo_repair_requests','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
 THEN RAISE EXCEPTION 'B074 photo repair receipt table privilege leaked'; END IF;
 FOR f IN SELECT * FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'b074\_photo\_repair\_%' LOOP
  n := n + 1;
  IF f.proowner<>'postgres'::regrole OR NOT f.prosecdef OR NOT ('search_path=pg_catalog, pg_temp'=ANY(f.proconfig))
   OR has_function_privilege('anon',f.oid,'EXECUTE')
   OR NOT has_function_privilege('authenticated',f.oid,'EXECUTE') OR NOT has_function_privilege('service_role',f.oid,'EXECUTE')
  THEN RAISE EXCEPTION 'B074 photo repair function privilege: %',f.proname; END IF;
 END LOOP;
 IF n <> 2 THEN RAISE EXCEPTION 'B074 photo repair functions: expected 2, found %',n; END IF;
END $b074photo$;
DO $b089$ DECLARE t text; f record; BEGIN
 FOREACH t IN ARRAY ARRAY['b089_action_fact_producers','lease_party_intents','lease_party_intent_versions','lease_move_out_notices','lease_move_out_notice_versions','lease_intent_receipts','lease_intent_staff_actions','lease_intent_audit'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=('app.'||t)::regclass)
    OR has_table_privilege('anon','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_table_privilege('authenticated','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_table_privilege('service_role','app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') THEN
   RAISE EXCEPTION 'B089 private table privilege leaked: %',t;
  END IF;
 END LOOP;
 FOR f IN SELECT * FROM pg_proc WHERE pronamespace='app'::regnamespace AND (proname LIKE 'b089_%' OR proname='read_effective_move_out_notice') LOOP
  IF f.proowner<>'postgres'::regrole OR f.prosecdef IS DISTINCT FROM (f.proname<>'b089_immutable')
   OR NOT ('search_path=pg_catalog, pg_temp'=ANY(f.proconfig))
   OR has_function_privilege('anon',f.oid,'EXECUTE')
   OR has_function_privilege('authenticated',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname='b089_effective_move_out_notices')
   OR has_function_privilege('service_role',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname NOT IN ('b089_immutable','b089_effective_move_out_notices'))
  THEN RAISE EXCEPTION 'B089 function privilege: %',f.proname; END IF;
 END LOOP;
END $b089$;
DO $b086$ DECLARE t text; r text; f record; BEGIN
 FOREACH t IN ARRAY ARRAY['app.b086_upload_intents','app.b086_report_screenshots','app.b086_report_screenshot_links'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=t::regclass) THEN RAISE EXCEPTION 'B086 RLS off: %',t; END IF;
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(r,t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN RAISE EXCEPTION 'B086 table grant: % %',r,t; END IF;
  END LOOP;
 END LOOP;
 IF (SELECT count(*) FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'b086_%') <> 12 THEN RAISE EXCEPTION 'B086 function count'; END IF;
 FOR f IN SELECT * FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'b086_%' LOOP
  IF f.proowner<>'postgres'::regrole OR f.prosecdef IS DISTINCT FROM (f.proname <> 'b086_guard') OR NOT ('search_path=pg_catalog, pg_temp'=ANY(f.proconfig))
   OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
   OR has_function_privilege('service_role',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname IN ('b086_enabled','b086_prepare','b086_bytes','b086_submit','b086_discard','b086_read','b086_expire','b086_gc_safe'))
  THEN RAISE EXCEPTION 'B086 function ACL/config: %',f.proname; END IF;
 END LOOP;
 SELECT * INTO f FROM pg_proc WHERE oid=to_regprocedure('app.b117_change_report(uuid,uuid,text,uuid,uuid,uuid,text,bigint,date,text,text,boolean,uuid)');
 IF NOT FOUND THEN RAISE EXCEPTION 'B117 screenshot overload missing'; END IF;
 IF NOT f.prosecdef OR f.proowner<>'postgres'::regrole OR NOT ('search_path=pg_catalog, pg_temp'=ANY(f.proconfig))
  OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
  OR NOT has_function_privilege('service_role',f.oid,'EXECUTE')
  OR EXISTS(SELECT 1 FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
 THEN RAISE EXCEPTION 'B117 screenshot overload ACL/config'; END IF;
END $b086$;

-- B-011 deposit-settlement gateways (S1a 20261123160000, S1b 20261123180000): service-only, migration-owned, SECURITY DEFINER,
-- search_path pinned; the private helpers have no application EXECUTE; every settlement table keeps RLS and no grants.
DO $b011_gateways$
DECLARE signature text; fn record; role_name text; t text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b011_stale_editor(uuid,uuid,text,uuid,uuid,uuid,bigint)',
  'app.b011_prepare_refund_proof(uuid,uuid,text,uuid,uuid,uuid,uuid,text,text,integer)',
  'app.b011_refund_proof_bytes(uuid,uuid,text,uuid,uuid,uuid,uuid,text)',
  'app.b011_refund_proof_read(uuid,uuid,text,uuid,uuid,uuid,uuid)',
  'app.b011_record_refund_with_proof(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text,uuid)',
  'app.b011_open(uuid,uuid,text,uuid,uuid,uuid,bigint)',
  'app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint)',
  'app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,integer)',
  'app.b011_view(uuid,uuid,text,uuid,text,uuid)',
  'app.b011_receipt_write(uuid,uuid,text,uuid,uuid,uuid,uuid,integer,text,text,text,uuid,boolean,bigint,bigint)',
  'app.b011_receipt_write(uuid,uuid,text,uuid,uuid,uuid,uuid,integer,text,text,text,uuid,boolean,bigint,bigint,bigint)',
  'app.b011_receipt_void(uuid,uuid,text,uuid,uuid,uuid,uuid,integer,text)',
  'app.b011_receipt_access(uuid,uuid,text,uuid,uuid,text,jsonb)',
  'app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,integer,bigint)',
  'app.b011_record_refund(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text)',
  'app.b011_record_topup(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text)',
  'app.b011_topup_view(uuid,uuid,text,uuid,text,uuid)',
  'app.b011_prepare_evidence_upload(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,uuid,text,text,integer)',
  'app.b011_evidence_bytes(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,text)',
  'app.b011_change_evidence(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,uuid,uuid,text)',
  'app.b011_attach_evidence(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,uuid,uuid,text,uuid,uuid,uuid,uuid)',
  'app.b011_evidence_read(uuid,uuid,text,uuid,text,uuid,uuid,integer,uuid,uuid)',
  'app.b011_handover_evidence_picker(uuid,uuid,text,uuid,uuid,uuid,uuid)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig[1] IS DISTINCT FROM 'search_path=pg_catalog, pg_temp'
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-011 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 FOREACH signature IN ARRAY ARRAY['app.b011_cancelling(uuid,uuid,integer)','app.b011_refund_proof_guard()','app.b011_scope(uuid,uuid,text)','app.b011_enabled(uuid,uuid,text)','app.b011_recheck(uuid,uuid,uuid)',
  'app.b011_admit(uuid,uuid,text,uuid)','app.b011_replay(uuid,uuid,text,uuid,uuid,jsonb)','app.b011_lines_json(uuid,integer,boolean)',
  'app.b011_receipt_total(uuid,uuid)','app.b011_receipt_lease_state_allowed(text)','app.b011_receipt_guard()',
  'app.b011_position(uuid)','app.b011_snapshot(uuid,integer)','app.b011_money(uuid)','app.b011_write_guard()','app.b011_can_bind_handover_evidence(text)','app.b011_evidence_guard()',
  'app.b011_evidence_lock(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid)','app.b011_evidence_json(uuid)'] LOOP
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_function_privilege(role_name,signature::regprocedure,'EXECUTE') THEN
    RAISE EXCEPTION 'B-011 helper EXECUTE to %: %',role_name,signature;
   END IF;
  END LOOP;
 END LOOP;
 FOREACH t IN ARRAY ARRAY['app.b011_cancelled_uploads','app.b011_refund_proofs','app.deposit_settlement_records','app.deposit_settlement_lines','app.deposit_settlement_evidence',
  'app.deposit_settlement_confirmations','app.deposit_settlement_payments','app.deposit_settlement_revisions',
  'app.deposit_receipts','app.deposit_receipt_heads','app.deposit_receipt_state','app.b011_receipt_proofs',
  'app.deposit_settlement_versions','app.b011_requests','app.deposit_settlement_topups','app.b011_evidence_assets','app.b011_settlement_upload_intents'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=t::regclass) THEN RAISE EXCEPTION 'B-011 table RLS is off: %',t; END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
    RAISE EXCEPTION 'B-011 table grant to % on %',role_name,t;
   END IF;
  END LOOP;
 END LOOP;
END $b011_gateways$;
-- B001-S3-bell / bell-2 (20261124100000 / 20261124150000): the four e-sign bell writers are service-only, migration-owned, SECURITY DEFINER, search_path
-- pinned; the flag/sender helpers and the INVOKER notice guard have no application EXECUTE; the notices table keeps RLS and no grants.
DO $b001s3_bell$
DECLARE signature text; fn record; role_name text;
BEGIN
 FOREACH signature IN ARRAY ARRAY['app.b001s3_bell_document_checked(uuid,uuid,uuid)','app.b001s3_bell_signer(uuid,uuid,uuid)','app.b001s3_bell_halted(uuid,uuid,uuid)','app.b001s3_bell_expired(uuid,uuid)'] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig[1] IS DISTINCT FROM 'search_path=pg_catalog, pg_temp'
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B001-S3-bell writer ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 IF (SELECT prosecdef FROM pg_proc WHERE oid='app.b001s3_esign_notice_guard()'::regprocedure) THEN
  RAISE EXCEPTION 'B001-S3-bell notice guard must be SECURITY INVOKER';
 END IF;
 FOREACH signature IN ARRAY ARRAY['app.b001s3_bell_enabled(uuid)','app.b001s3_bell_sender(uuid,uuid)','app.b001s3_esign_notice_guard()'] LOOP
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_function_privilege(role_name,signature::regprocedure,'EXECUTE') THEN
    RAISE EXCEPTION 'B001-S3-bell helper EXECUTE to %: %',role_name,signature;
   END IF;
  END LOOP;
 END LOOP;
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='app.b001s3_esign_notices'::regclass) THEN RAISE EXCEPTION 'B001-S3-bell table RLS is off'; END IF;
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_table_privilege(role_name,'app.b001s3_esign_notices','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
   RAISE EXCEPTION 'B001-S3-bell table grant to %',role_name;
  END IF;
 END LOOP;
END $b001s3_bell$;
-- B001-S3a (20261124110000): every new e-sign 3.0 helper and trigger function is SECURITY DEFINER with a pinned search_path and
-- S3ALINE-AUTH-5 exact app-schema helper ACLs (not public RPCs).
DO $s3line$
DECLARE fn record; api boolean;
BEGIN
 IF (SELECT count(*) FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'b001s3line_%') <> 13 THEN
   RAISE EXCEPTION 'S3ALINE helper inventory changed';
 END IF;
 FOR fn IN SELECT * FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'b001s3line_%' LOOP
   api:=fn.proname='b001s3line_gate';
   IF fn.prosecdef IS DISTINCT FROM (fn.proname<>'b001s3line_fence')
     OR NOT coalesce(fn.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'],false)
     OR has_function_privilege('service_role',fn.oid,'EXECUTE') IS DISTINCT FROM api
     OR has_function_privilege('anon',fn.oid,'EXECUTE') OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
     OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
     RAISE EXCEPTION 'S3ALINE helper ACL/config mismatch: %',fn.proname;
   END IF;
 END LOOP;
 -- Legacy table grants remain unchanged; the invoker trigger fences e-sign rows.
END $s3line$;

-- no anon/authenticated/PUBLIC EXECUTE; service_role may execute the two signer readers and generic-invite suppression.
-- S3a-mail adds signing_invite_guard, sync_signing_invites and generic_invite_suppressed (15 total).
DO $b001s3a$
DECLARE fn record; role_name text; svc_ok text[] := ARRAY['b001s3a_signer_facts','b001s3a_company_signer_ok','b001s3a_generic_invite_suppressed'];
BEGIN
 IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname LIKE 'b001s3a\_%') <> 15 THEN
  RAISE EXCEPTION 'B001-S3a functions missing';
 END IF;
 FOR fn IN SELECT p.* FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname LIKE 'b001s3a\_%' LOOP
  IF NOT fn.prosecdef OR fn.proconfig[1] IS DISTINCT FROM 'search_path=pg_catalog, pg_temp'
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B001-S3a function config/ACL mismatch: %',fn.proname;
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
   IF has_function_privilege(role_name,fn.oid,'EXECUTE') THEN RAISE EXCEPTION 'B001-S3a EXECUTE to %: %',role_name,fn.proname; END IF;
  END LOOP;
  IF has_function_privilege('service_role',fn.oid,'EXECUTE') IS DISTINCT FROM (fn.proname = ANY(svc_ok)) THEN
   RAISE EXCEPTION 'B001-S3a service_role EXECUTE mismatch: %',fn.proname;
  END IF;
 END LOOP;
END $b001s3a$;
-- B-129 PLT-57: read-only, service-only copy context; no table grants.
DO $b129$
DECLARE f record;
BEGIN
 IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname='app' AND p.proname IN ('b129_handoff_labels','b129_invitation_labels','b129_fallback_email_queued')) <> 3 THEN
  RAISE EXCEPTION 'B129 gateways missing'; END IF;
 FOR f IN SELECT p.* FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='app' AND p.proname LIKE 'b129_%' LOOP
  IF NOT f.prosecdef OR f.proconfig IS NULL OR NOT EXISTS(SELECT 1 FROM unnest(f.proconfig) x WHERE x LIKE 'search_path=%')
   OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
   OR NOT has_function_privilege('service_role',f.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
  THEN RAISE EXCEPTION 'B129 function ACL/config %',f.proname; END IF;
 END LOOP;
END $b129$;
-- B-120 PLT-55: all new tables private/RLS, public API roles cannot execute any helper.
DO $b120$
DECLARE f record; t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['b120_handoff_events','b120_handoff_recipients','b120_handoff_deliveries','b120_handoff_preferences','b120_admission_epochs'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=('app.'||t)::regclass)
   OR has_table_privilege('anon','app.'||t,'SELECT') OR has_table_privilege('authenticated','app.'||t,'SELECT')
   OR has_table_privilege('service_role','app.'||t,'SELECT') THEN RAISE EXCEPTION 'B120 table ACL/RLS %',t; END IF;
 END LOOP;
 -- PLT-55 self gateways have three exact signatures, including one private resolver.
 IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname='app' AND p.proname LIKE 'b120_self_preferences_%')<>3
 OR to_regprocedure('app.b120_self_preferences_identity(text,uuid,text)') IS NULL
 OR to_regprocedure('app.b120_self_preferences_read(text,uuid,text)') IS NULL
 OR to_regprocedure('app.b120_self_preferences_patch(text,uuid,text,boolean,boolean,uuid)') IS NULL
 THEN RAISE EXCEPTION 'PLT-55 preference function inventory mismatch'; END IF;
 IF EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='app' AND p.proname LIKE 'b120_self_preferences_%'
   AND (NOT p.prosecdef OR NOT coalesce(p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'],false)))
 THEN RAISE EXCEPTION 'PLT-55 preference definer configuration mismatch'; END IF;
 FOR f IN SELECT p.* FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname LIKE 'b120_%' LOOP
  IF f.proconfig IS NULL OR NOT EXISTS(SELECT 1 FROM unnest(f.proconfig) x WHERE x LIKE 'search_path=%')
   OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
  THEN RAISE EXCEPTION 'B120 function ACL/config %',f.proname; END IF;
  IF has_function_privilege('service_role',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname=ANY(ARRAY[
   'b120_notification_allowed','b120_line_authorized','b120_category_allowed','b120_self_preferences_read','b120_self_preferences_patch','b120_self_channels','b120_bell_content','b120_legacy_email_allowed','b120_expire','b120_brand','b120_email_cancel','b120_pending','b120_context','b120_authorized','b120_email','b120_email_start','b120_push_fallback','b120_sent','b120_withhold','b120_pending_line']))
  THEN RAISE EXCEPTION 'B120 gateway allowlist %',f.proname; END IF;
 END LOOP;
END $b120$;
-- B136: private admission rows; only the bounded worker/start/status gateways
-- are callable by service_role. No access for anon/authenticated or PUBLIC.
DO $b136$
DECLARE f record; role_name text; t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['b136_rent_admissions','b136_rent_event_owners'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=('app.'||t)::regclass) THEN
   RAISE EXCEPTION 'B136 table RLS missing: %',t; END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,'app.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
    RAISE EXCEPTION 'B136 private admission table ACL: % %',t,role_name; END IF;
  END LOOP;
 END LOOP;
 IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='app' AND p.proname LIKE 'b136_%')<>19 THEN RAISE EXCEPTION 'B136 function inventory mismatch'; END IF;
 IF NOT EXISTS (
  SELECT 1 FROM pg_proc legacy JOIN pg_proc dated ON dated.proowner=legacy.proowner
   AND dated.proconfig=legacy.proconfig
   AND dated.proacl @> legacy.proacl AND legacy.proacl @> dated.proacl
  WHERE legacy.oid='app.b136_status(uuid,uuid,uuid,text)'::regprocedure
   AND dated.oid='app.b136_status(uuid,uuid,uuid,text,integer)'::regprocedure
 ) THEN RAISE EXCEPTION 'B136 status overload owner/config/ACL mismatch'; END IF;
 FOR f IN SELECT p.* FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='app' AND p.proname LIKE 'b136_%' LOOP
  IF NOT f.prosecdef OR f.proconfig IS NULL OR NOT EXISTS(SELECT 1 FROM unnest(f.proconfig) x WHERE x LIKE 'search_path=%')
   OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(CASE WHEN cardinality(coalesce(f.proacl,acldefault('f',f.proowner)))>0
    THEN coalesce(f.proacl,acldefault('f',f.proowner)) ELSE NULL::aclitem[] END) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
   OR has_function_privilege('service_role',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname IN (
     'b136_line_scope','b136_line_current','b136_pending_line','b136_claim_line','b136_email_start','b136_email_cancel','b136_status'))
  THEN RAISE EXCEPTION 'B136 function ACL/config: %',f.proname; END IF;
 END LOOP;
END $b136$;

-- F14: seven service-only gateways and one private predicate, with exact pins.
DO $f14$
DECLARE f record; signature text;
BEGIN
 IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='app' AND p.proname LIKE 'f14_%')<>8 THEN RAISE EXCEPTION 'F14 function inventory mismatch'; END IF;
 FOREACH signature IN ARRAY ARRAY[
  'app.f14_suppress_line_claim(uuid,uuid,uuid)',
  'app.f14_reservation_allowed(uuid,uuid,uuid,jsonb)',
  'app.f14_suppress_expiring_pushes(uuid,jsonb)',
  'app.f14_suppress_repair_queue(uuid,jsonb)',
  'app.f14_suppress_handoff_queue(uuid,boolean,jsonb)',
  'app.f14_b120_pending(uuid,boolean,integer)',
  'app.f14_email_fallback_scope(uuid,uuid,text)',
  'app.f14_suppress_delivery_attempt(uuid,uuid,text,text)'
 ] LOOP
  SELECT * INTO STRICT f FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT f.prosecdef OR f.proowner<>'postgres'::regrole
   OR NOT coalesce(f.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'],false)
   OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
   OR has_function_privilege('service_role',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname<>'f14_reservation_allowed')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) a
    WHERE a.privilege_type='EXECUTE' AND a.grantee<>f.proowner
     AND (f.proname='f14_reservation_allowed' OR a.grantee<>'service_role'::regrole OR a.is_grantable))
  THEN RAISE EXCEPTION 'F14 function ACL/config: %',signature; END IF;
 END LOOP;
END $f14$;

-- B001-S3a-30d (20261124130000): trigger-only; no caller may execute it directly.
DO $b001s3a30$
DECLARE fn record; role_name text;
BEGIN
 SELECT * INTO STRICT fn FROM pg_proc WHERE oid='app.b001s3a30_deadline_guard()'::regprocedure;
 IF NOT fn.prosecdef OR fn.proconfig[1] IS DISTINCT FROM 'search_path=pg_catalog, pg_temp'
  OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
  RAISE EXCEPTION 'B001-S3a-30d function config/ACL mismatch';
 END IF;
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_function_privilege(role_name,fn.oid,'EXECUTE') THEN
   RAISE EXCEPTION 'B001-S3a-30d EXECUTE to %',role_name;
  END IF;
 END LOOP;
END $b001s3a30$;
-- B001-S3b (20261124120000): the paper gateways are service-only, migration-owned, VOLATILE SECURITY DEFINER with search_path
-- pinned; helpers, guards and the two public-table triggers have no application EXECUTE; the three paper tables keep RLS + FORCE
-- and no grants; the write guard is SECURITY INVOKER.
DO $b001s3b_paper$
DECLARE signature text; fn record; role_name text; t text;
BEGIN
 FOREACH signature IN ARRAY ARRAY['app.b001s3b_paper_stage(uuid,uuid,text,uuid,uuid,uuid,text,bytea)','app.b001s3b_paper_unstage(uuid,uuid,text,uuid,uuid,uuid)',
  'app.b001s3b_paper_record(uuid,uuid,text,uuid,uuid,uuid,date,uuid[])','app.b001s3b_paper_view(uuid,uuid,text,uuid,text,uuid)',
  'app.b001s3b_paper_file(uuid,uuid,text,uuid,text,uuid,uuid)','app.b001s3b_paper_stage_sweep(text,integer)',
  'app.b001s3b_paper_void(uuid,uuid,text,uuid,uuid,uuid,uuid,text)','app.b001s3b_paper_void_history(uuid,uuid,text,uuid,uuid,timestamptz,uuid,integer)'] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig[1] IS DISTINCT FROM 'search_path=pg_catalog, pg_temp'
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B001-S3b gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 IF (SELECT prosecdef FROM pg_proc WHERE oid='app.b001s3b_paper_write_guard()'::regprocedure) THEN
  RAISE EXCEPTION 'B001-S3b write guard must be SECURITY INVOKER';
 END IF;
 FOREACH signature IN ARRAY ARRAY['app.b001s3b_enabled(uuid)','app.b001s3b_scope(uuid,uuid,text)','app.b001s3b_session_actor(uuid)',
  'app.b001s3b_staff_recheck(uuid,uuid,uuid)','app.b001s3b_admit(uuid,uuid,text,uuid)','app.b001s3b_org_today(uuid)','app.b001s3b_online_open(uuid,uuid)',
  'app.b001s3b_lease_signed(uuid,uuid)','app.b001s3b_reader_ok(uuid,uuid,uuid,uuid,text,uuid)','app.b001s3b_mime(bytea)',
  'app.b001s3b_paper_write_guard()','app.b001s3b_paper_archive_guard()','app.b001s3b_v3_paper_closed()','app.b001s3b_paper_final()','app.b001s3b_void_reason_valid(text)','app.b001s3b_void_ancestry(uuid,uuid)'] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF fn.proowner<>'postgres'::regrole OR fn.proconfig[1] IS DISTINCT FROM 'search_path=pg_catalog, pg_temp'
    OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
    RAISE EXCEPTION 'B001-S3b private helper owner/config/PUBLIC ACL mismatch: %',signature;
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_function_privilege(role_name,signature::regprocedure,'EXECUTE') THEN
    RAISE EXCEPTION 'B001-S3b helper EXECUTE to %: %',role_name,signature;
   END IF;
  END LOOP;
 END LOOP;
 FOREACH t IN ARRAY ARRAY['app.lease_paper_staged_files','app.lease_paper_contracts','app.lease_paper_contract_files','app.lease_paper_void_signature_snapshots'] LOOP
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid=t::regclass) THEN RAISE EXCEPTION 'B001-S3b table RLS/FORCE is off: %',t; END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
    RAISE EXCEPTION 'B001-S3b table grant to % on %',role_name,t;
   END IF;
  END LOOP;
 END LOOP;
END $b001s3b_paper$;
-- B-063 service-only gateway ACL/config probe, migration-owned VOLATILE vendor workbench reader.
DO $b063_gateway$
DECLARE fn record;
BEGIN
 SELECT * INTO STRICT fn FROM pg_proc WHERE oid='app.b063_vendor_workbench(text,uuid)'::regprocedure;
 IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
  OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
  OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
  OR has_function_privilege('anon',fn.oid,'EXECUTE')
  OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
  OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
    WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
  RAISE EXCEPTION 'B-063 gateway ACL/config mismatch: app.b063_vendor_workbench(text,uuid)';
 END IF;
END $b063_gateway$;
-- B-105 service-only gateways and internal helpers, migration-owned VOLATILE definers; private table revoked.
DO $b105_gateways$
DECLARE signature text; fn record; role_name text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b105_vendor_case(text,boolean)',
  'app.b105_vendor_case_admitted(text,boolean)',
  'app.b105_vendor_decide(text,boolean,uuid,text,date,text)',
  'app.b105_vendor_attach_photo(text,boolean,uuid,text,text,text,bigint,text)',
  'app.b105_enabled(uuid,boolean)',
  'app.b105_read_job(text,boolean)',
  'app.b105_vendor_write_job(text,boolean)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') <> (signature NOT LIKE 'app.b105_enabled%'
     AND signature NOT LIKE 'app.b105_read_job%' AND signature NOT LIKE 'app.b105_vendor_write_job%')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-105 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='app.b105_vendor_job_decisions'::regclass) THEN
  RAISE EXCEPTION 'B-105 table RLS is off';
 END IF;
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_table_privilege(role_name,'app.b105_vendor_job_decisions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
   OR has_any_column_privilege(role_name,'app.b105_vendor_job_decisions','SELECT,INSERT,UPDATE,REFERENCES') THEN
   RAISE EXCEPTION 'B-105 table privilege leaked to %',role_name;
  END IF;
 END LOOP;
END $b105_gateways$;
-- B-109 ADV-METER service-only gateway ACL/config probe; the config table keeps RLS and no application grants.
DO $b109_gateways$
DECLARE signature text; fn record; role_name text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b109_shared_meter_save(uuid,uuid,text,uuid,uuid,uuid,uuid[],text,numeric)',
  'app.b109_shared_meter_view(uuid,uuid,text,uuid,uuid)',
  'app.b109_shared_meter_split(uuid,uuid,text,uuid,uuid,date,numeric,bigint)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-109 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='app.b109_shared_meter_configs'::regclass) THEN
  RAISE EXCEPTION 'B-109 config table RLS is off';
 END IF;
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_table_privilege(role_name,'app.b109_shared_meter_configs','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
   OR has_any_column_privilege(role_name,'app.b109_shared_meter_configs','SELECT,INSERT,UPDATE,REFERENCES') THEN
   RAISE EXCEPTION 'B-109 config table grant to %',role_name;
  END IF;
 END LOOP;
END $b109_gateways$;
-- B-076a service-only phone-history reader ACL/config probe (migration-owned, VOLATILE, no table).
DO $b076a_gateway$
DECLARE fn record;
BEGIN
 SELECT * INTO STRICT fn FROM pg_proc WHERE oid='app.b076a_phone_history(uuid,uuid,text,uuid,uuid,bigint,integer)'::regprocedure;
 IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
  OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
  OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
  OR has_function_privilege('anon',fn.oid,'EXECUTE')
  OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
  OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
    WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
  RAISE EXCEPTION 'B-076a gateway ACL/config mismatch';
 END IF;
END $b076a_gateway$;
-- B-076 S3 service-only record-history reader ACL/config probe (migration-owned, VOLATILE, no table).
DO $b076_gateway$
DECLARE fn record;
BEGIN
 SELECT * INTO STRICT fn FROM pg_proc WHERE oid='app.b076_record_history(uuid,uuid,text,uuid,text,uuid,bigint,integer)'::regprocedure;
 IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
  OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
  OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
  OR has_function_privilege('anon',fn.oid,'EXECUTE')
  OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
  OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
    WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
  RAISE EXCEPTION 'B-076 gateway ACL/config mismatch';
 END IF;
END $b076_gateway$;
-- B-077 今天「稍後再說」: three service-only gateways; helpers and the owner-link trigger function granted to no one;
-- both tables RLS on with no application grants.
DO $b077_snooze$
DECLARE signature text; fn record; role_name text; tbl text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b077_snooze_list(uuid,uuid,text,uuid,jsonb)',
  'app.b077_snooze_save(uuid,uuid,text,uuid,text,uuid,text,integer,text,date)',
  'app.b077_snooze_clear(uuid,uuid,text,uuid,text)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-077 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 FOREACH signature IN ARRAY ARRAY['app.b077_actor(uuid,uuid,text,uuid)','app.b077_source_token(uuid,text,uuid)','app.b077_owner_link_event()'] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR fn.provolatile<>(CASE WHEN signature LIKE 'app.b077_source_token%' THEN 's' ELSE 'v' END)::"char"
   OR has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-077 internal function ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 FOREACH tbl IN ARRAY ARRAY['app.b077_today_snoozes','app.b077_owner_link_events'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=tbl::regclass) THEN RAISE EXCEPTION 'B-077 table RLS is off: %',tbl; END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,tbl,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege(role_name,tbl,'SELECT,INSERT,UPDATE,REFERENCES') THEN
    RAISE EXCEPTION 'B-077 table grant to % on %',role_name,tbl;
   END IF;
  END LOOP;
 END LOOP;
END $b077_snooze$;
-- B-110 service-only gateways and internal helpers, migration-owned VOLATILE definers; private table revoked.
DO $b110_gateways$
DECLARE signature text; fn record; role_name text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b110_vendor_share(text,boolean,text,text)',
  'app.b110_staff_share(uuid,uuid,text,uuid,boolean,uuid,text,boolean)',
  'app.b110_staff_revoke(uuid,uuid,text,uuid,boolean,uuid)',
  'app.b110_share_view(text,boolean)',
  'app.b110_share_photo(text,boolean,uuid)',
  'app.b110_enabled(uuid,boolean)',
  'app.b110_expires_at(app.case_shares)',
  'app.b110_live(app.case_shares,timestamptz)',
  'app.b110_share_for(uuid,uuid,text,uuid,uuid,text,boolean)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') <> (signature NOT LIKE 'app.b110_enabled(%' AND signature NOT LIKE 'app.b110_expires_at(%' AND signature NOT LIKE 'app.b110_live(%' AND signature NOT LIKE 'app.b110_share_for(%')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-110 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='app.case_shares'::regclass) THEN
  RAISE EXCEPTION 'B-110 table RLS is off';
 END IF;
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_table_privilege(role_name,'app.case_shares','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
   OR has_any_column_privilege(role_name,'app.case_shares','SELECT,INSERT,UPDATE,REFERENCES') THEN
   RAISE EXCEPTION 'B-110 table privilege leaked to %',role_name;
  END IF;
 END LOOP;
END $b110_gateways$;
DO $b104_helpers$
DECLARE signature text; fn record; table_name text; role_name text;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'app.b104_current_repair_version(uuid,uuid)',
    'app.b104_vendor_command_exists(uuid,uuid,uuid)',
    'app.b104_vendor_latest_event(uuid,uuid,uuid,uuid)'
  ] LOOP
    SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
    IF NOT fn.prosecdef OR fn.provolatile <> 's'
      OR fn.proowner <> 'postgres'::regrole
      OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
      OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
      OR has_function_privilege('anon',fn.oid,'EXECUTE')
      OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
      OR EXISTS (SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) acl
        WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') THEN
      RAISE EXCEPTION 'B-104 helper ACL/config mismatch: %',signature;
    END IF;
  END LOOP;
  FOREACH table_name IN ARRAY ARRAY[
    'b013_estimate_heads','b013_estimate_versions','b013_estimate_decisions',
    'b013_repair_emergencies','b013_repair_appointments','b013_repair_commands','b013_repair_event_outbox'
  ] LOOP
    FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      IF has_table_privilege(role_name,('app.'||table_name)::regclass,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
        RAISE EXCEPTION 'B-104 private table privilege leaked: % %',role_name,table_name;
      END IF;
    END LOOP;
  END LOOP;
END $b104_helpers$;
-- B-112 service-only gateways and internal helpers, migration-owned VOLATILE definers; private ledger revoked.
DO $b112_gateways$
DECLARE signature text; fn record; role_name text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b112_vendor_address(text,uuid,boolean)',
  'app.b112_save_vendor_address(text,uuid,boolean,uuid,integer,text)',
  'app.b112_enabled(uuid,boolean)',
  'app.b112_account_profile(text,uuid,boolean,boolean)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') <> (signature NOT LIKE 'app.b112_enabled%' AND signature NOT LIKE 'app.b112_account_profile%')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-112 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='app.b112_address_saves'::regclass) THEN
  RAISE EXCEPTION 'B-112 table RLS is off';
 END IF;
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_table_privilege(role_name,'app.b112_address_saves','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
   OR has_any_column_privilege(role_name,'app.b112_address_saves','SELECT,INSERT,UPDATE,REFERENCES') THEN
   RAISE EXCEPTION 'B-112 table privilege leaked to %',role_name;
  END IF;
 END LOOP;
END $b112_gateways$;
-- B-065 service-only gateways and internal helpers, migration-owned VOLATILE definers; private table revoked.
DO $b065_gateways$
DECLARE signature text; fn record; role_name text; table_name text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b065_issuer_view(text,uuid,boolean)',
  'app.b065_save_issuer_type(text,uuid,boolean,uuid,text)',
  'app.b065_enabled(uuid,boolean)',
  'app.b065_account_contact(text,uuid,boolean,boolean)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') <> (signature NOT LIKE 'app.b065_enabled%' AND signature NOT LIKE 'app.b065_account_contact%')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-065 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 FOREACH table_name IN ARRAY ARRAY['app.b065_issuer_types','app.b065_issuer_requests'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=table_name::regclass) THEN
   RAISE EXCEPTION 'B-065 table RLS is off: %',table_name;
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,REFERENCES') THEN
    RAISE EXCEPTION 'B-065 table privilege leaked to % on %',role_name,table_name;
   END IF;
  END LOOP;
 END LOOP;
END $b065_gateways$;
-- B-091 owner-rule gateway ACL/config probe; both tables keep RLS and no application grants.
DO $b091_gateways$
DECLARE signature text; fn record; role_name text; table_name text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b091_owner_rule_set(uuid,uuid,text,uuid,uuid,text,integer,text)',
  'app.b091_owner_rule_view(uuid,uuid,text,uuid)',
  'app.b091_staff_rule_changes(uuid,uuid,text,uuid,uuid,bigint,integer)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-091 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 FOREACH table_name IN ARRAY ARRAY['app.b091_owner_rule_revisions','app.b091_owner_rule_commands'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=table_name::regclass) THEN
   RAISE EXCEPTION 'B-091 table RLS is off: %',table_name;
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,REFERENCES') THEN
    RAISE EXCEPTION 'B-091 table grant to % on %',role_name,table_name;
   END IF;
  END LOOP;
 END LOOP;
END $b091_gateways$;
-- J3 step 2 S1 / MGT-170: the named gateways are service_role-only; all underlying helpers remain private.
DO $j32_full_bill$
DECLARE signature text; fn record; role_name text; priv text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.j32_registration_append_only()',
  'app.j32_postlease_offerable(app.j32_electricity_registrations,date)',
  'app.b011_electricity_link_guard()',
  'app.j32_registration_current(app.j32_electricity_registrations)',
  'app.j32_registration_unbilled(app.j32_electricity_registrations)',
  'app.j32_same_electricity_period(app.j32_electricity_registrations,uuid)',
  'app.j32_allocation_deducted(uuid,uuid)',
  'app.j32_postlease_end(uuid,uuid,date)',
  'app.j32_postlease_rows(uuid,uuid,uuid,integer,integer)',
  'app.j32_electricity_deducted(uuid,uuid)',
  'app.j32_deducted_invoice_guard()',
  'app.j32_deducted_allocations(uuid,uuid,text,uuid,uuid)',
  'app.j32_move_in_allocation(uuid,uuid,uuid[],boolean)',
  'app.j32_mgt170_ready()',
  'app.j32_flag_on(uuid,text)',
  'app.j32_full_bill_plan(uuid,uuid,date,date)',
  'app.j32_full_bill_plans(uuid,uuid[],date,date)',
  'app.j32_plan_row(uuid,date,uuid,uuid,text,text,text,text,text,date,date,boolean,date,date,jsonb,numeric,uuid[],boolean,uuid,date,text)',
  'app.j32_full_bill_preview(uuid,uuid,text,uuid,date)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR (signature IN ('app.j32_full_bill_plan(uuid,uuid,date,date)',
                     'app.j32_full_bill_plans(uuid,uuid[],date,date)',
                     'app.j32_full_bill_preview(uuid,uuid,text,uuid,date)') AND fn.provolatile <> 's')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') <> (signature LIKE 'app.j32_full_bill_preview%' OR signature LIKE 'app.j32_deducted_allocations%' OR signature LIKE 'app.j32_move_in_allocation%')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'J3.2 function ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='app.j32_electricity_registrations'::regclass AND relrowsecurity) THEN
  RAISE EXCEPTION 'J3.2 registration RLS missing';
 END IF;
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
   IF has_table_privilege(role_name,'app.j32_electricity_registrations',priv) THEN
    RAISE EXCEPTION 'J3.2 registration grant: % %',role_name,priv;
   END IF;
  END LOOP;
 END LOOP;
END $j32_full_bill$;
-- B-094 RO-RENEW R1/R2 (OWN-36): the reader and both answer overloads are service-only SECURITY DEFINER with a pinned search_path;
-- the three private helpers are executable by no application role.
DO $b094_renewal$
DECLARE signature text; fn record; role_name text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b094_owner_renewal_home(uuid,uuid,text,uuid)',
  'app.b094_owner_renewal_answer(uuid,uuid,text,uuid,uuid,uuid,integer,text)',
  'app.b094_owner_renewal_answer(uuid,uuid,text,uuid,uuid,uuid,integer,integer,text)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-094 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 FOREACH signature IN ARRAY ARRAY['app.b094_renewal_enabled(uuid)','app.b094_renewal_owner(uuid,uuid,text,uuid)','app.b094_asks_owner(uuid,text,text,text,bigint,text,bigint)'] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.proowner<>'postgres'::regrole OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-094 helper ACL/config mismatch: %',signature;
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_function_privilege(role_name,fn.oid,'EXECUTE') THEN RAISE EXCEPTION 'B-094 helper executable by %: %',role_name,signature; END IF;
  END LOOP;
 END LOOP;
END $b094_renewal$;
-- J3 step 2 S2a: only the issue command may be called by service_role; receipts and helpers stay private.
DO $j32_full_bill_issue$
DECLARE signature text; fn record; role_name text; priv text; tbl text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.j32_issue_append_only()',
  'app.j32_issue_result(text,uuid,uuid,uuid,text,bigint,boolean)',
  'app.j32_issue_authority(uuid,uuid,text,uuid)',
  'app.j32_issue_flags_on(uuid)',
  'app.j32_full_bill_issue(uuid,uuid,text,uuid,uuid,uuid,date,text)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') <> (signature LIKE 'app.j32_full_bill_issue%')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'J3.2 S2a function ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 FOREACH tbl IN ARRAY ARRAY['app.j32_full_bill_occurrences','app.j32_full_bill_commands'] LOOP
  IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid=tbl::regclass AND relrowsecurity) THEN
   RAISE EXCEPTION 'J3.2 S2a RLS missing: %',tbl;
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
    IF has_table_privilege(role_name,tbl,priv) THEN
     RAISE EXCEPTION 'J3.2 S2a grant: % % %',tbl,role_name,priv;
    END IF;
   END LOOP;
  END LOOP;
 END LOOP;
END $j32_full_bill_issue$;
-- J3 step 2 S2b: only the registration gateway may be called by service_role; withdrawals and helpers stay private.
DO $j32_electricity_registration$
DECLARE signature text; fn record; role_name text; priv text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.j32_withdrawal_append_only()',
  'app.j32_registration_append_only()',
  'app.j32_electricity_withdraw(uuid,text,uuid)',
  'app.j32_electricity_sync(uuid,uuid,text,uuid,uuid,text)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') <> (signature LIKE 'app.j32_electricity_sync%')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'J3.2 S2b function ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='app.j32_electricity_withdrawals'::regclass AND relrowsecurity) THEN
  RAISE EXCEPTION 'J3.2 S2b withdrawal RLS missing';
 END IF;
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
   IF has_table_privilege(role_name,'app.j32_electricity_withdrawals',priv) THEN
    RAISE EXCEPTION 'J3.2 S2b withdrawal grant: % %',role_name,priv;
   END IF;
  END LOOP;
 END LOOP;
END $j32_electricity_registration$;
-- B-109b service-only functions: the pure split helper (IMMUTABLE) and the run config gateway (VOLATILE); the
-- replaced app.b109_shared_meter_split keeps the B-109 probe above.
DO $b109b_functions$
DECLARE signature text; fn record;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b109_split_shares(jsonb,bigint,bigint)',
  'app.b109b_run_config(uuid,uuid,text,uuid,uuid,date,date)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>(CASE WHEN signature LIKE 'app.b109_split_shares%' THEN 'i' ELSE 'v' END)::"char"
   OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-109b function ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
END $b109b_functions$;
-- B-097 / B-098 service-only gateways, migration-owned VOLATILE definers; private tables revoked.
DO $b097_gateways$
DECLARE signature text; fn record; role_name text; table_name text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b097_vendor_done_view(text,boolean)',
  'app.b097_vendor_complete(text,boolean,uuid,text)',
  'app.b097_staff_reopen(uuid,uuid,text,uuid,boolean,uuid,uuid,text)',
  'app.b098_vendor_tenant_phone(text,boolean)',
  'app.b097_reopen_open(app.b097_completions,timestamp with time zone)',
  'app.b097_supersede_completion()'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') <> (signature NOT LIKE 'app.b097_reopen_open%' AND signature NOT LIKE 'app.b097_supersede_completion%')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-097 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 FOREACH table_name IN ARRAY ARRAY['app.b097_completions','app.b097_requests'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=table_name::regclass) THEN
   RAISE EXCEPTION 'B-097 table RLS is off: %',table_name;
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,REFERENCES') THEN
    RAISE EXCEPTION 'B-097 table privilege leaked to % on %',role_name,table_name;
   END IF;
  END LOOP;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='b097_supersede_completion' AND tgrelid='public.maintenance_tickets'::regclass
  AND tgfoid='app.b097_supersede_completion()'::regprocedure AND tgenabled='O') THEN
  RAISE EXCEPTION 'B-097 supersede trigger missing or disabled';
 END IF;
END $b097_gateways$;
-- B-088 TEN-VISIT: seventeen service-only gateways (writers pin lock_timeout=3s) and eighteen internal helpers with no role
-- EXECUTE; the four private tables revoked with RLS on; the trigger that notes a reopen enabled.
DO $b088_visit$
DECLARE signature text; fn record; role_name text; table_name text; writer boolean; gateway boolean;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b088_record_visit(uuid,uuid,text,uuid,boolean,uuid,uuid,text,text,text[])',
  'app.b088_respond_time(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,text[])',
  'app.b088_tenant_visits(uuid,uuid,text,uuid,boolean,uuid,uuid[])',
  'app.b088_enabled(uuid,boolean)',
  'app.b088_tenant_actor(uuid,uuid,text,uuid,uuid,boolean)',
  'app.b088_tenant_actor(uuid,uuid,text,uuid,uuid,boolean,boolean)',
  'app.b088_current_slots(uuid,uuid)',
  'app.b088_time_state(uuid,uuid)',
  'app.b088_slots_ok(text[])',
  'app.b088_reopened(uuid,uuid)',
  'app.b088_answer(uuid,uuid)',
  'app.b088_entry_open(uuid,uuid)',
  'app.b088_entered_by_staff(uuid,uuid)',
  'app.b088_tenant_left(uuid,uuid)',
  'app.b088_tenant_chooses(uuid,uuid)',
  'app.b088_agreed_by(uuid,uuid)',
  'app.b088_home_lived_in(uuid,uuid)',
  'app.b088_note_reopen()',
  'app.b088_join_cancelled_at(uuid,uuid)',
  'app.b088_lives_there(uuid,uuid,uuid)',
  'app.b088_waits(uuid,uuid)',
  'app.b088_waits_again(uuid,uuid)',
  'app.b088_staff_visit_again(uuid,uuid,text,uuid,boolean,uuid)',
  'app.b088_tenant_ask(uuid,uuid,text,uuid,boolean,uuid,uuid)',
  'app.b088_vendor_reopen(text)',
  'app.b088_vendor_waits(text,boolean)',
  'app.b088_staff_reopen(uuid,uuid)',
  'app.b088_choose_again(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text[])',
  'app.b088_vendor_phone(text,boolean,uuid,timestamp with time zone,uuid)',
  'app.b088_staff_phone(uuid,uuid,text,uuid,boolean,uuid,uuid,timestamp with time zone,uuid)',
  'app.b088_staff_recorded(uuid,uuid)',
  'app.b088_answer_changeable(uuid,uuid)',
  'app.b088_staff_may_record(uuid,uuid)',
  'app.b088_repair_tenant(uuid,uuid)',
  'app.b088_repair_tenants(uuid,uuid)',
  'app.b088_staff_record_answer(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,uuid,text[])',
  'app.b088_change_answer(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text[])',
  'app.b088_staff_answer(uuid,uuid,text,uuid,boolean,uuid)',
  'app.b088_lease_tenants(uuid,uuid,text,uuid,boolean)',
  'app.b088_tenant_recorded(uuid,uuid,text,uuid,boolean,uuid,uuid)',
  'app.b088_vendor_recorded(text,boolean)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  writer:=signature LIKE 'app.b088_record_visit%' OR signature LIKE 'app.b088_respond_time%'
   OR signature LIKE 'app.b088_choose_again%' OR signature LIKE 'app.b088_vendor_phone%' OR signature LIKE 'app.b088_staff_phone%'
   OR signature LIKE 'app.b088_staff_record_answer%' OR signature LIKE 'app.b088_change_answer%';
  gateway:=writer OR signature LIKE 'app.b088_tenant_visits%' OR signature LIKE 'app.b088_staff_visit_again%' OR signature LIKE 'app.b088_tenant_ask%'
   OR signature LIKE 'app.b088_vendor_reopen%' OR signature LIKE 'app.b088_vendor_waits%' OR signature LIKE 'app.b088_staff_reopen%'
   OR signature LIKE 'app.b088_staff_answer%' OR signature LIKE 'app.b088_lease_tenants%'
   OR signature LIKE 'app.b088_tenant_recorded%' OR signature LIKE 'app.b088_vendor_recorded%';
  IF fn.prosecdef <> (signature NOT LIKE 'app.b088_slots_ok%') OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM (CASE WHEN writer THEN ARRAY['search_path=pg_catalog, pg_temp','lock_timeout=3s'] ELSE ARRAY['search_path=pg_catalog, pg_temp'] END)
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') <> gateway
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-088 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 FOREACH table_name IN ARRAY ARRAY['app.b088_visit_events','app.b088_time_responses','app.b088_visit_reopens','app.b088_repair_named'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=table_name::regclass) THEN
   RAISE EXCEPTION 'B-088 table RLS is off: %',table_name;
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,REFERENCES') THEN
    RAISE EXCEPTION 'B-088 table privilege leaked to % on %',role_name,table_name;
   END IF;
  END LOOP;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='b088_note_reopen' AND tgrelid='public.maintenance_tickets'::regclass
  AND tgfoid='app.b088_note_reopen()'::regprocedure AND tgenabled='O') THEN
  RAISE EXCEPTION 'B-088 reopen trigger missing or disabled';
 END IF;
END $b088_visit$;
-- B-095 VEN-VISIT S1: five service-only gateways (writers pin lock_timeout=3s) and five internal helpers with no role
-- EXECUTE; both private tables revoked with RLS on. The replaced legacy writers keep lock_timeout=3s (CREATE OR REPLACE
-- resets settings; the migration restates the 20261107151000 ALTERs) and stay service-only.
DO $b095_visit$
DECLARE signature text; fn record; role_name text; table_name text; writer boolean; gateway boolean;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b095_vendor_propose(text,boolean,uuid,timestamp with time zone,text)',
  'app.b095_vendor_record_phone(text,boolean,uuid,timestamp with time zone)',
  'app.b095_staff_record_phone(uuid,uuid,text,uuid,boolean,uuid,uuid,timestamp with time zone)',
  'app.b095_vendor_visit(text,boolean)',
  'app.b095_staff_visit(uuid,uuid,text,uuid,boolean,uuid)',
  'app.b095_vendor_write(text,boolean,uuid,text,timestamp with time zone,text)',
  'app.b095_enabled(uuid,boolean)',
  'app.b095_blocker(uuid,uuid,text,uuid)',
  'app.b095_legacy_proposal_closed(uuid)',
  'app.b095_record(uuid,uuid,uuid,uuid,uuid,text,timestamp with time zone,text,text,uuid,uuid,uuid,uuid,jsonb)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  writer:=signature LIKE 'app.b095_vendor_propose%' OR signature LIKE 'app.b095_vendor_record_phone%'
   OR signature LIKE 'app.b095_staff_record_phone%' OR signature LIKE 'app.b095_vendor_write%';
  gateway:=(writer AND signature NOT LIKE 'app.b095_vendor_write%') OR signature LIKE 'app.b095_vendor_visit%' OR signature LIKE 'app.b095_staff_visit%';
  IF NOT fn.prosecdef OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM (CASE WHEN writer THEN ARRAY['search_path=pg_catalog, pg_temp','lock_timeout=3s'] ELSE ARRAY['search_path=pg_catalog, pg_temp'] END)
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') <> gateway
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-095 gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 FOREACH signature IN ARRAY ARRAY[
  'app.b013_record_vendor_appointment(uuid,uuid,text,uuid,uuid,text,timestamp with time zone,timestamp with time zone,timestamp with time zone,timestamp with time zone,text,bytea)',
  'app.b013_record_appointment(uuid,uuid,text,uuid,uuid,uuid,uuid,text,timestamp with time zone,timestamp with time zone,timestamp with time zone,timestamp with time zone,bytea,text)'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.proowner<>'postgres'::regrole OR NOT ('lock_timeout=3s'=ANY(coalesce(fn.proconfig,'{}')))
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE') OR has_function_privilege('authenticated',fn.oid,'EXECUTE') THEN
   RAISE EXCEPTION 'B-095 replaced legacy writer ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 FOREACH table_name IN ARRAY ARRAY['app.b095_requests','app.b095_time_agreements'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=table_name::regclass) THEN
   RAISE EXCEPTION 'B-095 table RLS is off: %',table_name;
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,REFERENCES') THEN
    RAISE EXCEPTION 'B-095 table privilege leaked to % on %',role_name,table_name;
   END IF;
  END LOOP;
 END LOOP;
END $b095_visit$;
-- B118: append-only slot evidence, no app-role table access, helper private.
DO $b118$
DECLARE f record; role_name text; table_name text:='app.b118_slot_agreements';
BEGIN
 SELECT * INTO STRICT f FROM pg_proc WHERE oid='app.b118_slot_match(uuid,uuid,timestamptz)'::regprocedure;
 IF NOT f.prosecdef OR f.proconfig IS NULL OR NOT EXISTS(SELECT 1 FROM unnest(f.proconfig) cfg WHERE cfg LIKE 'search_path=%')
  OR EXISTS(SELECT 1 FROM aclexplode(CASE WHEN cardinality(coalesce(f.proacl,acldefault('f',f.proowner)))>0
   THEN coalesce(f.proacl,acldefault('f',f.proowner)) ELSE NULL::aclitem[] END) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
 THEN RAISE EXCEPTION 'B118 helper config/ACL'; END IF;
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=table_name::regclass) THEN RAISE EXCEPTION 'B118 table RLS off'; END IF;
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_function_privilege(role_name,f.oid,'EXECUTE')
   OR has_table_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
   OR has_any_column_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,REFERENCES')
  THEN RAISE EXCEPTION 'B118 privilege mismatch: %',role_name; END IF;
 END LOOP;
END $b118$;
-- B-119 slice B1 (R8-ON-BEHALF): two service-only gateways (the writer pins lock_timeout=3s), four internal helpers
-- with no role EXECUTE (the trigger function included), both private tables revoked with RLS on. The replaced
-- app.b105_vendor_decide keeps its B-105 config and grants (checked by the B-105 block above).
-- B-119 B2 adds three service-only gateways (prepare and bytes pin lock_timeout=3s, the file read does not), the
-- operator-only expiry sweep and the intent guard (no role EXECUTE), the private intent table, and replaces the
-- B1 writer with an optional defaulted file argument.
DO $b119_proxy$
DECLARE signature text; fn record; role_name text; table_name text; writer boolean; gateway boolean;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b119_staff_record_acceptance(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,date,text,uuid)',
  'app.b119_staff_acceptance_context(uuid,uuid,text,uuid,boolean,uuid)',
  'app.b119_evidence_prepare(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,integer)',
  'app.b119_evidence_bytes(uuid,uuid,text,uuid,boolean,uuid,text)',
  'app.b119_evidence_read(uuid,uuid,text,uuid,boolean,uuid)',
  'app.b119_evidence_expire(integer)',
  'app.b119_enabled(uuid,boolean)',
  'app.b119_admit_staff(uuid,uuid,text,uuid,boolean,uuid,boolean)',
  'app.b119_open_job(uuid,uuid)',
  'app.b119_decision_guard()',
  'app.b119_evidence_guard()'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  writer:=signature LIKE 'app.b119_staff_record_acceptance%' OR signature LIKE 'app.b119_evidence_prepare%'
   OR signature LIKE 'app.b119_evidence_bytes%';
  gateway:=writer OR signature LIKE 'app.b119_staff_acceptance_context%' OR signature LIKE 'app.b119_evidence_read%';
  IF (signature NOT LIKE '%_guard()' AND NOT fn.prosecdef) OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM (CASE WHEN writer THEN ARRAY['search_path=pg_catalog, pg_temp','lock_timeout=3s'] ELSE ARRAY['search_path=pg_catalog, pg_temp'] END)
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') <> gateway
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-119 function ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM pg_proc WHERE proname='b119_staff_record_acceptance' AND pronamespace='app'::regnamespace AND pronargs<>12) THEN
  RAISE EXCEPTION 'B-119: a superseded proxy-acceptance writer overload remains';
 END IF;
 FOREACH table_name IN ARRAY ARRAY['app.b119_vendor_acceptance_events','app.b119_requests','app.b119_evidence_intents'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=table_name::regclass) THEN
   RAISE EXCEPTION 'B-119 table RLS is off: %',table_name;
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,REFERENCES')
   THEN RAISE EXCEPTION 'B-119 table privilege mismatch: % %',role_name,table_name; END IF;
  END LOOP;
 END LOOP;
END $b119_proxy$;
-- J7 step 5: three internal report helpers (no role EXECUTE); the replaced B-120 and center functions keep
-- their grants (checked by the B-120 block above).
DO $j7_report$
DECLARE signature text; fn record;
BEGIN
 FOREACH signature IN ARRAY ARRAY['app.j7_report_statement(uuid,text,uuid)','app.j7_report_covered(uuid,uuid)','app.j7_report_property(uuid,uuid,uuid)'] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.proowner<>'postgres'::regrole OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, app']
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'J7 report helper ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
END $j7_report$;

-- B-102 INV-ROOM: the new room-issue gateway and the replaced B2 invite functions stay service-only definers.
DO $b102_invites$
DECLARE signature text; fn record;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.unit_line_issue_room(uuid,uuid,uuid,text,uuid)',
  'app.unit_line_ensure_room(uuid,uuid,uuid,text,uuid)',
  'app.unit_line_issue(uuid,uuid,text,uuid)',
  'app.unit_line_rotate(uuid,uuid,text,uuid)',
  'app.unit_line_accept(uuid,uuid,text,uuid,text,text,text,uuid,text)',
  'app.unit_line_include_on_lease(uuid,uuid,uuid,uuid[])'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v'
   OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-102 invite function ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
END $b102_invites$;
-- B-092 OWN-UNITS: the owner units reader is a service-only VOLATILE definer.
DO $b092_units$
DECLARE fn record;
BEGIN
 SELECT * INTO STRICT fn FROM pg_proc WHERE oid='app.b092_owner_units(uuid,uuid,text,uuid)'::regprocedure;
 IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
  OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
  OR has_function_privilege('anon',fn.oid,'EXECUTE') OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
  OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
  RAISE EXCEPTION 'B-092 owner units ACL/config mismatch';
 END IF;
END $b092_units$;
-- B-092 RO-UNIT: the owner single-unit reader is a service-only VOLATILE definer.
DO $b092_unit$
DECLARE fn record;
BEGIN
 SELECT * INTO STRICT fn FROM pg_proc WHERE oid='app.b092_owner_unit(uuid,uuid,text,uuid,uuid,uuid)'::regprocedure;
 IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
  OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
  OR has_function_privilege('anon',fn.oid,'EXECUTE') OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
  OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
  RAISE EXCEPTION 'B-092 owner unit ACL/config mismatch';
 END IF;
END $b092_unit$;
-- B-059: two service-only VOLATILE definer gateways, one internal flag helper (owner only) and four STABLE definer
-- RLS helpers that authenticated may execute (and nobody else); both tables RLS on with no application grant.
DO $b059$
DECLARE fn record; sig text; role_name text;
BEGIN
 FOREACH sig IN ARRAY ARRAY['app.b059_assign_view(uuid,uuid,text,uuid,uuid)','app.b059_assign_save(uuid,uuid,text,uuid,uuid,uuid,uuid[])'] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=sig::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR NOT has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('anon',fn.oid,'EXECUTE') OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-059 gateway ACL/config mismatch: %', sig;
  END IF;
 END LOOP;
 FOREACH sig IN ARRAY ARRAY['app.b059_scoped_orgs()','app.b059_visible_units()','app.b059_own_members()','app.b059_ticket_visible(uuid)','app.b059_flag_on(uuid)'] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=sig::regprocedure;
  IF NOT fn.prosecdef OR fn.provolatile<>'s' OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
   OR has_function_privilege('anon',fn.oid,'EXECUTE') OR has_function_privilege('service_role',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE') IS DISTINCT FROM (sig<>'app.b059_flag_on(uuid)')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-059 RLS helper ACL/config mismatch: %', sig;
  END IF;
 END LOOP;
 FOREACH sig IN ARRAY ARRAY['app.b059_unit_assignments','app.b059_assign_commands'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=sig::regclass) THEN RAISE EXCEPTION 'B-059 table RLS off: %', sig; END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,sig,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
    RAISE EXCEPTION 'B-059 table grant: % on %', role_name, sig;
   END IF;
  END LOOP;
 END LOOP;
 IF (SELECT count(*) FROM pg_policy WHERE polname IN ('b059_maint_unit_scope','b059_maint_unit_photo_scope') AND NOT polpermissive)<>2 THEN
  RAISE EXCEPTION 'B-059 restrictive policies missing';
 END IF;
END $b059$;
-- B-065 phase B P1 stamp gateways (service-only; writers also lock_timeout=3s), internal helpers with no role EXECUTE,
-- the IMMUTABLE art check; three private tables with RLS on and no application privileges.
DO $b065_stamp$
DECLARE signature text; fn record; role_name text; table_name text; gateway boolean; writer boolean;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'app.b065_stamp_view(text,uuid,boolean)',
  'app.b065_stamp_preview_by_grant(text,uuid,uuid)',
  'app.b065_receipt_stamp(text,uuid,boolean)',
  'app.b065_receipt_stamp_by_grant(text,uuid,uuid)',
  'app.b065_save_stamp(text,uuid,boolean,uuid,text,text,text,text,integer[])',
  'app.b065_save_stamp_by_grant(text,uuid,uuid,uuid,text,text,text,text,integer[])',
  'app.b065_consent_stamp(text,uuid,boolean,uuid,text,text,text,text,text,integer[])',
  'app.b065_consent_stamp_by_grant(text,uuid,uuid,uuid,text,text,text,text,text,integer[])',
  'app.b065_stamp_version_guard()',
  'app.b065_stamp_consent_guard()',
  'app.b065_stamp_inputs(public.vendor_profiles)',
  'app.b065_inputs_sha256(jsonb)',
  'app.b065_inputs_fit(jsonb)',
  'app.b065_art_meta_ok(text,text,text,integer[])',
  'app.b065_grant_enabled(uuid)',
  'app.b065_stamp_account(text,uuid,boolean,boolean)',
  'app.b065_stamp_grant(text,uuid,uuid,boolean)',
  'app.b065_stamp_locks(uuid,uuid)',
  'app.b065_stamp_state(uuid,uuid,public.vendor_profiles,text)',
  'app.b065_stamp_write(text,text,uuid,uuid,uuid,uuid,public.vendor_profiles,uuid,text,text,text,text,text,integer[])'
 ] LOOP
  SELECT * INTO STRICT fn FROM pg_proc WHERE oid=signature::regprocedure;
  gateway:=signature ~ '^app\.b065_(stamp_view|stamp_preview_by_grant|receipt_stamp|receipt_stamp_by_grant|save_stamp|save_stamp_by_grant|consent_stamp|consent_stamp_by_grant)\(';
  writer:=signature ~ '^app\.b065_(save|consent)_stamp';
  IF NOT fn.prosecdef OR fn.provolatile<>'v' OR fn.proowner<>'postgres'::regrole
   OR fn.proconfig IS DISTINCT FROM (CASE WHEN writer THEN ARRAY['search_path=pg_catalog, pg_temp','lock_timeout=3s']
     ELSE ARRAY['search_path=pg_catalog, pg_temp'] END)
   OR has_function_privilege('service_role',fn.oid,'EXECUTE') <> gateway
   OR has_function_privilege('anon',fn.oid,'EXECUTE')
   OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
     WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
   RAISE EXCEPTION 'B-065 stamp gateway ACL/config mismatch: %',signature;
  END IF;
 END LOOP;
 SELECT * INTO STRICT fn FROM pg_proc WHERE oid='app.b065_svg_canonical(text)'::regprocedure;
 IF fn.prosecdef OR fn.provolatile<>'i' OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
  OR has_function_privilege('service_role',fn.oid,'EXECUTE') OR has_function_privilege('anon',fn.oid,'EXECUTE')
  OR has_function_privilege('authenticated',fn.oid,'EXECUTE')
  OR EXISTS(SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') THEN
  RAISE EXCEPTION 'B-065 stamp gateway ACL/config mismatch: app.b065_svg_canonical(text)';
 END IF;
 FOREACH table_name IN ARRAY ARRAY['app.b065_stamp_versions','app.b065_stamp_consents','app.b065_stamp_requests'] LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=table_name::regclass) THEN
   RAISE EXCEPTION 'B-065 stamp table RLS is off: %',table_name;
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,REFERENCES') THEN
    RAISE EXCEPTION 'B-065 stamp table privilege leaked to % on %',role_name,table_name;
   END IF;
  END LOOP;
 END LOOP;
END $b065_stamp$;
SQL

default_file="supabase/migrations/20261030130000_default_function_privileges.sql"
if [[ -f "$default_file" ]]; then
  psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<'SQL'
SET ROLE postgres;
CREATE FUNCTION public.rpc_default_priv_probe() RETURNS integer
LANGUAGE sql AS $$ SELECT 1 $$;
RESET ROLE;
SET ROLE supabase_admin;
CREATE FUNCTION public.rpc_default_priv_probe_admin() RETURNS integer
LANGUAGE sql AS $$ SELECT 1 $$;
RESET ROLE;
SQL

  probe="$(psql -X "$scratch_url" -v ON_ERROR_STOP=1 -tA <<'SQL'
SELECT proname || ' anon=' || has_function_privilege('anon', oid, 'EXECUTE')
    || ' authenticated=' || has_function_privilege('authenticated', oid, 'EXECUTE')
    || ' public=' || has_function_privilege('public', oid, 'EXECUTE')
FROM pg_proc
WHERE proname IN ('rpc_default_priv_probe', 'rpc_default_priv_probe_admin')
ORDER BY proname;
SQL
)"
  echo "$probe"

  probe_ok="$(psql -X "$scratch_url" -v ON_ERROR_STOP=1 -tA <<'SQL'
SELECT bool_and(
  NOT has_function_privilege('anon', oid, 'EXECUTE')
  AND NOT has_function_privilege('authenticated', oid, 'EXECUTE')
  AND NOT has_function_privilege('public', oid, 'EXECUTE')
)
FROM pg_proc
WHERE proname IN ('rpc_default_priv_probe', 'rpc_default_priv_probe_admin');
SQL
)"
  if [[ "$probe_ok" != "t" ]]; then
    echo "A function created after the default-privilege migration is still executable by anon, authenticated, or PUBLIC." >&2
    exit 1
  fi

  psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q -c \
    "DROP FUNCTION public.rpc_default_priv_probe(); DROP FUNCTION public.rpc_default_priv_probe_admin();"
  echo "default-privilege probe: enforced"
else
  echo "default-privilege probe: skipped (migration not in tree)"
fi

table_state="$(psql -X "$scratch_url" -v ON_ERROR_STOP=1 -tA <<'SQL'
SELECT CASE
  WHEN to_regclass('public.gotrue_confirm_uses') IS NULL THEN 'missing'
  WHEN EXISTS (
    SELECT 1
    FROM (VALUES ('anon'), ('authenticated'), ('public')) AS r(role)
    CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(perm)
    WHERE has_table_privilege(r.role, 'public.gotrue_confirm_uses', p.perm)
  ) THEN 'granted'
  ELSE 'none'
END;
SQL
)"
echo "gotrue_confirm_uses anon/authenticated/public: ${table_state}"
if [[ -f supabase/migrations/20261030110000_gotrue_confirm_single_use.sql && "$table_state" != "none" ]]; then
  echo "anon, authenticated, or PUBLIC can use public.gotrue_confirm_uses (${table_state})" >&2
  exit 1
fi

# Stand in for PR #18 when those functions are not in this database. Grant
# broadly, re-apply the lock migration, require the intended EXECUTE, then
# drop only the stand-ins so the public scan below stays the real schema.
if [[ -f supabase/migrations/20261030100000_lock_public_function_execute.sql ]]; then
real_utility="$(psql -X "$scratch_url" -v ON_ERROR_STOP=1 -tA <<'SQL'
SELECT (
  to_regprocedure('public.post_reversal(uuid, text, uuid)') IS NOT NULL
  AND to_regprocedure('public.utility_runs_fill_unit_id()') IS NOT NULL
  AND to_regprocedure('public.utility_runs_reuse_open_period()') IS NOT NULL
  AND to_regprocedure('app.audit_event(uuid, text, jsonb)') IS NOT NULL
);
SQL
)"
if [[ "$real_utility" == "t" ]]; then
  echo "utility function revoke probe: real functions"
  lock_notices="$(psql -X "$scratch_url" -v ON_ERROR_STOP=1 -f supabase/migrations/20261030100000_lock_public_function_execute.sql 2>&1)"
  if printf '%s\n' "$lock_notices" | grep -E "skip missing function (public\.post_reversal\(uuid, text, uuid\)|public\.utility_runs_fill_unit_id|public\.utility_runs_reuse_open_period|app\.audit_event)"; then
    echo "lock migration NOTICE-skipped a #18 function" >&2
    exit 1
  fi
  echo "utility NOTICE skip: none"
  echo "permission table (anon / authenticated / public EXECUTE):"
  psql -X "$scratch_url" -v ON_ERROR_STOP=1 <<'SQL'
SELECT sig,
       has_function_privilege('anon', sig::regprocedure, 'EXECUTE') AS anon,
       has_function_privilege('authenticated', sig::regprocedure, 'EXECUTE') AS authenticated,
       has_function_privilege('public', sig::regprocedure, 'EXECUTE') AS public
FROM (VALUES
  ('public.post_reversal(uuid, text)'),
  ('public.post_reversal(uuid, text, uuid)'),
  ('public.utility_runs_fill_unit_id()'),
  ('public.utility_runs_reuse_open_period()'),
  ('app.audit_event(uuid, text, jsonb)')
) AS f(sig)
ORDER BY 1;
SQL
  utility_ok="$(psql -X "$scratch_url" -v ON_ERROR_STOP=1 -tA <<'SQL'
SELECT
  NOT has_function_privilege('anon', 'public.post_reversal(uuid, text)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.post_reversal(uuid, text)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'public.post_reversal(uuid, text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.post_reversal(uuid, text, uuid)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.post_reversal(uuid, text, uuid)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'public.post_reversal(uuid, text, uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.utility_runs_fill_unit_id()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.utility_runs_fill_unit_id()', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.utility_runs_fill_unit_id()', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.utility_runs_reuse_open_period()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.utility_runs_reuse_open_period()', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.utility_runs_reuse_open_period()', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'app.audit_event(uuid, text, jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'app.audit_event(uuid, text, jsonb)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'app.audit_event(uuid, text, jsonb)', 'EXECUTE');
SQL
)"
  if [[ "$utility_ok" != "t" ]]; then
    echo "utility function revoke probe failed" >&2
    exit 1
  fi
  echo "stand-ins=0"
  echo "utility function revoke probe: enforced"
else
echo "utility function revoke probe"
psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<'SQL'
CREATE TABLE IF NOT EXISTS public.fn_priv_probe_created (sig text PRIMARY KEY);
TRUNCATE public.fn_priv_probe_created;
DO $body$
BEGIN
  IF to_regprocedure('public.post_reversal(uuid, text, uuid)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.post_reversal(p_txn uuid, p_reason text, p_invoice uuid)
      RETURNS uuid LANGUAGE sql AS $sql$ SELECT p_txn $sql$
    $fn$;
    INSERT INTO public.fn_priv_probe_created VALUES ('public.post_reversal(uuid, text, uuid)');
  END IF;
  IF to_regprocedure('public.utility_runs_fill_unit_id()') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.utility_runs_fill_unit_id()
      RETURNS trigger LANGUAGE plpgsql AS $sql$ BEGIN RETURN NEW; END $sql$
    $fn$;
    INSERT INTO public.fn_priv_probe_created VALUES ('public.utility_runs_fill_unit_id()');
  END IF;
  IF to_regprocedure('public.utility_runs_reuse_open_period()') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.utility_runs_reuse_open_period()
      RETURNS trigger LANGUAGE plpgsql AS $sql$ BEGIN RETURN NEW; END $sql$
    $fn$;
    INSERT INTO public.fn_priv_probe_created VALUES ('public.utility_runs_reuse_open_period()');
  END IF;
  IF to_regprocedure('app.audit_event(uuid, text, jsonb)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION app.audit_event(p_org uuid, p_event text, p_detail jsonb)
      RETURNS void LANGUAGE plpgsql AS $sql$ BEGIN RETURN; END $sql$
    $fn$;
    INSERT INTO public.fn_priv_probe_created VALUES ('app.audit_event(uuid, text, jsonb)');
  END IF;
END
$body$;
GRANT EXECUTE ON FUNCTION public.post_reversal(uuid, text, uuid) TO PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.utility_runs_fill_unit_id() TO PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.utility_runs_reuse_open_period() TO PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.audit_event(uuid, text, jsonb) TO PUBLIC, anon, authenticated;
SQL
{
  echo "SET client_min_messages TO warning;"
  echo "\\i supabase/migrations/20261030100000_lock_public_function_execute.sql"
} | psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q

utility_priv="$(psql -X "$scratch_url" -v ON_ERROR_STOP=1 -tA <<'SQL'
SELECT 'public.post_reversal(uuid, text, uuid)'
    || ' anon=' || has_function_privilege('anon', 'public.post_reversal(uuid, text, uuid)', 'EXECUTE')
    || ' authenticated=' || has_function_privilege('authenticated', 'public.post_reversal(uuid, text, uuid)', 'EXECUTE')
    || ' public=' || has_function_privilege('public', 'public.post_reversal(uuid, text, uuid)', 'EXECUTE')
UNION ALL
SELECT 'public.utility_runs_fill_unit_id()'
    || ' anon=' || has_function_privilege('anon', 'public.utility_runs_fill_unit_id()', 'EXECUTE')
    || ' authenticated=' || has_function_privilege('authenticated', 'public.utility_runs_fill_unit_id()', 'EXECUTE')
    || ' public=' || has_function_privilege('public', 'public.utility_runs_fill_unit_id()', 'EXECUTE')
UNION ALL
SELECT 'public.utility_runs_reuse_open_period()'
    || ' anon=' || has_function_privilege('anon', 'public.utility_runs_reuse_open_period()', 'EXECUTE')
    || ' authenticated=' || has_function_privilege('authenticated', 'public.utility_runs_reuse_open_period()', 'EXECUTE')
    || ' public=' || has_function_privilege('public', 'public.utility_runs_reuse_open_period()', 'EXECUTE')
UNION ALL
SELECT 'app.audit_event(uuid, text, jsonb)'
    || ' anon=' || has_function_privilege('anon', 'app.audit_event(uuid, text, jsonb)', 'EXECUTE')
    || ' authenticated=' || has_function_privilege('authenticated', 'app.audit_event(uuid, text, jsonb)', 'EXECUTE')
    || ' public=' || has_function_privilege('public', 'app.audit_event(uuid, text, jsonb)', 'EXECUTE')
UNION ALL
SELECT 'stand-ins=' || count(*)::text FROM public.fn_priv_probe_created;
SQL
)"
echo "$utility_priv"
utility_ok="$(psql -X "$scratch_url" -v ON_ERROR_STOP=1 -tA <<'SQL'
SELECT
  NOT has_function_privilege('anon', 'public.post_reversal(uuid, text, uuid)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.post_reversal(uuid, text, uuid)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'public.post_reversal(uuid, text, uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.utility_runs_fill_unit_id()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.utility_runs_fill_unit_id()', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.utility_runs_fill_unit_id()', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.utility_runs_reuse_open_period()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.utility_runs_reuse_open_period()', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.utility_runs_reuse_open_period()', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'app.audit_event(uuid, text, jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'app.audit_event(uuid, text, jsonb)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'app.audit_event(uuid, text, jsonb)', 'EXECUTE');
SQL
)"
if [[ "$utility_ok" != "t" ]]; then
  echo "utility function revoke probe failed" >&2
  exit 1
fi
psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<'SQL'
DO $drop$
DECLARE sig text;
BEGIN
  FOR sig IN SELECT fn_priv_probe_created.sig FROM public.fn_priv_probe_created LOOP
    EXECUTE 'DROP FUNCTION ' || sig;
  END LOOP;
END
$drop$;
DROP TABLE public.fn_priv_probe_created;
SQL
echo "utility function revoke probe: enforced"
fi
else
  echo "utility function revoke probe: skipped (lock migration not in tree)"
fi

if [[ -f "$is_member_file" ]]; then
  echo "is_member revoke probe"
  echo "permission table before/after (anon / authenticated / service_role / public EXECUTE):"
  member_report="$(psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<SQL
CREATE TEMP TABLE is_member_priv (
  phase text PRIMARY KEY,
  anon boolean NOT NULL,
  authenticated boolean NOT NULL,
  service_role boolean NOT NULL,
  public boolean NOT NULL
);
INSERT INTO is_member_priv
SELECT 'before',
       has_function_privilege('anon', 'app.is_member(uuid)', 'EXECUTE'),
       has_function_privilege('authenticated', 'app.is_member(uuid)', 'EXECUTE'),
       has_function_privilege('service_role', 'app.is_member(uuid)', 'EXECUTE'),
       has_function_privilege('public', 'app.is_member(uuid)', 'EXECUTE');
\\i ${is_member_file}
INSERT INTO is_member_priv
SELECT 'after',
       has_function_privilege('anon', 'app.is_member(uuid)', 'EXECUTE'),
       has_function_privilege('authenticated', 'app.is_member(uuid)', 'EXECUTE'),
       has_function_privilege('service_role', 'app.is_member(uuid)', 'EXECUTE'),
       has_function_privilege('public', 'app.is_member(uuid)', 'EXECUTE');
SELECT phase,
       'app.is_member(uuid)' AS sig,
       anon,
       authenticated,
       service_role,
       public
FROM is_member_priv
ORDER BY phase DESC;
\pset tuples_only on
SELECT 'is_member_check=' || (
  (SELECT anon AND authenticated AND service_role AND public FROM is_member_priv WHERE phase = 'before')
  AND
  (SELECT NOT anon AND authenticated AND service_role AND NOT public FROM is_member_priv WHERE phase = 'after')
)::text;
SQL
)"
  printf '%s\n' "$member_report"
  if ! printf '%s\n' "$member_report" | grep -q 'is_member_check=true'; then
    echo "app.is_member anon/PUBLIC revoke check failed" >&2
    exit 1
  fi
  echo "is_member revoke probe: enforced"
else
  echo "is_member revoke probe: skipped (migration not in tree)"
fi

# fn_id_photo_drop_wm and fn_lease_close_end_date come from migrations that
# may already be on main and are not in this branch. The revoke file no-ops
# when they are absent. Create them here, grant EXECUTE, re-apply that file
# twice, and require anon, authenticated, and PUBLIC to lose EXECUTE. Drop
# only the stand-ins so the allowlist scan below stays the real schema.
trigger_revoke_file="supabase/migrations/20261030150000_revoke_id_photo_lease_close_execute.sql"
if [[ -f "$trigger_revoke_file" ]]; then
  echo "merged trigger revoke probe"
  psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<'SQL'
SET ROLE postgres;
CREATE TABLE IF NOT EXISTS public.fn_priv_trigger_created (sig text PRIMARY KEY);
TRUNCATE public.fn_priv_trigger_created;
DO $body$
BEGIN
  IF to_regprocedure('public.fn_id_photo_drop_wm()') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.fn_id_photo_drop_wm()
      RETURNS trigger LANGUAGE plpgsql AS $sql$ BEGIN RETURN OLD; END $sql$
    $fn$;
    INSERT INTO public.fn_priv_trigger_created VALUES ('public.fn_id_photo_drop_wm()');
  END IF;
  IF to_regprocedure('public.fn_lease_close_end_date()') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.fn_lease_close_end_date()
      RETURNS trigger LANGUAGE plpgsql AS $sql$ BEGIN RETURN NEW; END $sql$
    $fn$;
    INSERT INTO public.fn_priv_trigger_created VALUES ('public.fn_lease_close_end_date()');
  END IF;
END
$body$;
GRANT EXECUTE ON FUNCTION public.fn_id_photo_drop_wm() TO PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_lease_close_end_date() TO PUBLIC, anon, authenticated;
RESET ROLE;
SQL
  {
    echo "SET ROLE postgres;"
    printf '\\i %s\n' "$trigger_revoke_file"
    printf '\\i %s\n' "$trigger_revoke_file"
    echo "RESET ROLE;"
  } | psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q
  echo "permission table (anon / authenticated / public EXECUTE):"
  psql -X "$scratch_url" -v ON_ERROR_STOP=1 <<'SQL'
SELECT sig,
       has_function_privilege('anon', sig::regprocedure, 'EXECUTE') AS anon,
       has_function_privilege('authenticated', sig::regprocedure, 'EXECUTE') AS authenticated,
       has_function_privilege('public', sig::regprocedure, 'EXECUTE') AS public
FROM (VALUES
  ('public.fn_id_photo_drop_wm()'),
  ('public.fn_lease_close_end_date()')
) AS f(sig)
ORDER BY 1;
SQL
  trigger_ok="$(psql -X "$scratch_url" -v ON_ERROR_STOP=1 -tA <<'SQL'
SELECT
  NOT has_function_privilege('anon', 'public.fn_id_photo_drop_wm()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.fn_id_photo_drop_wm()', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.fn_id_photo_drop_wm()', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.fn_lease_close_end_date()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.fn_lease_close_end_date()', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.fn_lease_close_end_date()', 'EXECUTE');
SQL
)"
  if [[ "$trigger_ok" != "t" ]]; then
    echo "merged trigger revoke probe failed" >&2
    exit 1
  fi
  psql -X "$scratch_url" -v ON_ERROR_STOP=1 -q <<'SQL'
SET ROLE postgres;
DO $drop$
DECLARE sig text;
BEGIN
  FOR sig IN SELECT fn_priv_trigger_created.sig FROM public.fn_priv_trigger_created LOOP
    EXECUTE 'DROP FUNCTION ' || sig;
  END LOOP;
END
$drop$;
DROP TABLE public.fn_priv_trigger_created;
RESET ROLE;
SQL
  echo "merged trigger revoke probe: enforced"
else
  echo "merged trigger revoke probe: skipped (migration not in tree)"
fi

psql -X "$scratch_url" -v ON_ERROR_STOP=1 -tA -F $'\t' <<'SQL' > "$scan_path"
SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
       has_function_privilege('anon', p.oid, 'EXECUTE'),
       has_function_privilege('authenticated', p.oid, 'EXECUTE')
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.prokind = 'f'
  AND NOT EXISTS (
    SELECT 1 FROM pg_depend d
    WHERE d.objid = p.oid
      AND d.classid = 'pg_proc'::regclass
      AND d.deptype = 'e'
  )
ORDER BY 1;
SQL

lock_file="supabase/migrations/20261030100000_lock_public_function_execute.sql"
if [[ -f "$lock_file" ]]; then
  mode="full"
else
  mode="forward"
fi
echo "privilege gate: ${mode}"

python3 - "$mode" supabase/rpc-allowlist.txt "$scan_path" <<'PY'
import pathlib, sys
mode, allow_path, scan_path = sys.argv[1:]

def norm(signature: str) -> str:
    return "".join(signature.split()).lower()

mode_for = {}
current = "authenticated"
for raw in pathlib.Path(allow_path).read_text().splitlines():
    line = raw.strip()
    if not line or line.startswith("#"):
        if line.startswith("# @mode "):
            current = line.split()[2]
            if current == "any":
                sys.stderr.write("@mode any is rejected: anon must not execute any public function\n")
                sys.exit(1)
            if current != "authenticated":
                sys.stderr.write(f"unknown allowlist mode: {line}\n")
                sys.exit(1)
        continue
    if current != "authenticated":
        sys.stderr.write(f"allowlist entry is not authenticated-only: {line}\n")
        sys.exit(1)
    mode_for[norm(line)] = current

rows = []
for raw in pathlib.Path(scan_path).read_text().splitlines():
    if not raw.strip():
        continue
    sig, anon, auth = raw.split("\t")
    rows.append((sig, anon == "t", auth == "t"))

anon_hits = [sig for sig, anon, _auth in rows if anon]
print(f"anon executable public functions: {len(anon_hits)}")
if anon_hits:
    sys.stderr.write("anon can execute public functions:\n")
    for sig in anon_hits:
        sys.stderr.write(f"  {sig}\n")
    sys.exit(1)

exposed = [(sig, anon, auth) for sig, anon, auth in rows if anon or auth]
print(f"exposed public functions: {len(exposed)}")
unexpected = []
for sig, anon, auth in exposed:
    grant = mode_for.get(norm(sig))
    flags = f"anon={'yes' if anon else 'no'} authenticated={'yes' if auth else 'no'}"
    if grant is None:
        unexpected.append(sig)
        print(f"  UNLISTED {sig} {flags}")
    elif anon:
        unexpected.append(sig)
        print(f"  ANON {sig} {flags}")
    else:
        print(f"  ok {sig} {flags} mode={grant}")

if mode == "forward":
    # anon is already required to be zero. A function introduced at or after
    # the default-privilege change must be allowlisted to be executable by
    # authenticated. Older authenticated exposure is printed above.
    import re
    introduced = set()
    root = pathlib.Path("supabase/migrations")
    for path in sorted(root.glob("*.sql")):
        version = path.name.split("_", 1)[0]
        if version < "20261030130000":
            continue
        text = path.read_text()
        for match in re.finditer(
            r"create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)",
            text,
            flags=re.IGNORECASE,
        ):
            introduced.add(match.group(1).lower())
    gated = [sig for sig in unexpected if sig.split(".", 1)[1].split("(", 1)[0].lower() in introduced]
    if gated:
        sys.stderr.write("New migration exposes a function that is not allowlisted:\n")
        for sig in gated:
            sys.stderr.write(f"  {sig}\n")
        sys.exit(1)
    print("forward gate: anon execute is zero; historical authenticated exposure was not failed")
    sys.exit(0)

if unexpected:
    sys.stderr.write("Public functions executable by authenticated and not allowlisted:\n")
    for sig in unexpected:
        sys.stderr.write(f"  {sig}\n")
    sys.exit(1)
print("full gate: anon execute is zero; allowlist matches exposure")
PY
