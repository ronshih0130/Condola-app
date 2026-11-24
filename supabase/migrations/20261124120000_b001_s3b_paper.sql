-- FILE: supabase/migrations/20261124120000_b001_s3b_paper.sql
-- B-001 slice B001-S3b: the 3.0 paper-contract back end (Ron PR-075 split). Design: condola-hub
-- 20-build/receipts/b001-s3b/design-note-r1.md. Stories: MGT-158-AC5, AC7, AC10, AC11, AC13, AC14, TEN-60-AC4, OWN-37-AC2/AC3.
--
-- What changes:
--   * Three private tables in schema app: lease_paper_staged_files (one file per stage request), lease_paper_contracts
--     (one recorded paper signing per lease, with 簽約日) and lease_paper_contract_files (1..20 files). No public.files
--     row, no storage object: paper file names, bytes and hashes live only here (S3-R10). RLS ON + FORCE, no grant to
--     anon, authenticated or service_role; writes are admitted only for the migration owner (INVOKER guard).
--   * Service-only SECURITY DEFINER gateways (B-011 admission order): app.b001s3b_paper_stage / _unstage / _record,
--     readers app.b001s3b_paper_view / _file, and the stage sweep app.b001s3b_paper_stage_sweep (platform setting
--     paper_stage_sweep, absent = OFF; dry run counts only; deleting needs mode 'delete' in the setting AND the call).
--   * public.lease_signed_pdfs: BEFORE INSERT trigger b001s3b_v3_paper_closed refuses every new legacy row on an org whose
--     brand_v2 and brand_v3 are both on (app.org_brand_v3_effective; S3-R12, PR-068 / PR-073 a). Recorded v2 change.
--   * public.esign_versions: BEFORE INSERT trigger b001s3b_paper_final refuses any new version on a lease with a recorded
--     3.0 paper contract, or on a 3.0 org with a legacy lease_signed_pdfs row (MGT-158-AC11 / AC14, paper is final). Fires after a_b001_parent_before_version (name order), so it runs
--     under the lease row lock.
-- Flag: paper_contract_v3 (org feature_flags JSON true AND both brand flags; the env kill PAPER_CONTRACT_V3_ENABLED is the
-- app's). No flag, row or outbound change. Sorts after 20261124110000 (S3a, reserved) and 20261124100000 (S3-bell).

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $b001s3b_preflight$
BEGIN
  IF to_regprocedure('app.org_brand_v3_effective(uuid)') IS NULL
    OR to_regprocedure('public.b017_authorize(uuid,uuid,uuid,text,boolean)') IS NULL
    OR to_regprocedure('app.b056_member_paused(uuid,uuid)') IS NULL
    OR to_regprocedure('app.b001_lock_parent_before_case()') IS NULL THEN
    RAISE EXCEPTION 'B001-S3b preflight: a required helper is missing' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.esign_versions'::regclass
                  AND tgname = 'a_b001_parent_before_version' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'B001-S3b preflight: the e-sign lease lock trigger is missing' USING ERRCODE = '23514';
  END IF;
END $b001s3b_preflight$;

-- (1) Tables.
CREATE TABLE app.lease_paper_staged_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  uploaded_by uuid NOT NULL REFERENCES auth.users(id),
  session_id uuid NOT NULL,
  request_id uuid NOT NULL,
  file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255 AND file_name !~ '[[:cntrl:]/\\]'),
  mime_type text NOT NULL CHECK (mime_type IN ('application/pdf','image/jpeg','image/png','image/webp')),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 8388608),
  sha256 text NOT NULL,
  content bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (org_id, request_id),
  FOREIGN KEY (org_id, lease_id) REFERENCES public.leases(org_id, id) ON DELETE CASCADE,
  CONSTRAINT b001s3b_staged_size CHECK (size_bytes = octet_length(content)),
  CONSTRAINT b001s3b_staged_sha CHECK (sha256 = encode(sha256(content), 'hex')),
  CONSTRAINT b001s3b_staged_magic CHECK (mime_type = CASE
    WHEN substring(content FROM 1 FOR 4) = '\x25504446'::bytea THEN 'application/pdf'
    WHEN substring(content FROM 1 FOR 3) = '\xffd8ff'::bytea THEN 'image/jpeg'
    WHEN substring(content FROM 1 FOR 8) = '\x89504e470d0a1a0a'::bytea THEN 'image/png'
    WHEN substring(content FROM 1 FOR 4) = '\x52494646'::bytea AND substring(content FROM 9 FOR 4) = '\x57454250'::bytea THEN 'image/webp'
  END)
);
CREATE INDEX lease_paper_staged_owner_idx ON app.lease_paper_staged_files (org_id, lease_id, uploaded_by);
CREATE INDEX lease_paper_staged_age_idx ON app.lease_paper_staged_files (created_at);

CREATE TABLE app.lease_paper_contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  signed_on date NOT NULL CHECK (signed_on >= DATE '1900-01-01'),
  uploaded_by uuid NOT NULL REFERENCES auth.users(id),
  request_id uuid NOT NULL,
  source_staged_ids uuid[] NOT NULL,
  file_count smallint NOT NULL CHECK (file_count BETWEEN 1 AND 20),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, request_id),
  -- One paper contract per lease: paper is final, and there is no correction path (design OQ-S3B-1).
  UNIQUE (org_id, lease_id),
  CHECK (cardinality(source_staged_ids) = file_count),
  FOREIGN KEY (org_id, lease_id) REFERENCES public.leases(org_id, id)
);

CREATE TABLE app.lease_paper_contract_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  contract_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 20),
  file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255 AND file_name !~ '[[:cntrl:]/\\]'),
  mime_type text NOT NULL CHECK (mime_type IN ('application/pdf','image/jpeg','image/png','image/webp')),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 8388608),
  sha256 text NOT NULL,
  content bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (contract_id, position),
  FOREIGN KEY (org_id, contract_id) REFERENCES app.lease_paper_contracts(org_id, id),
  CONSTRAINT b001s3b_file_size CHECK (size_bytes = octet_length(content)),
  CONSTRAINT b001s3b_file_sha CHECK (sha256 = encode(sha256(content), 'hex')),
  CONSTRAINT b001s3b_file_magic CHECK (mime_type = CASE
    WHEN substring(content FROM 1 FOR 4) = '\x25504446'::bytea THEN 'application/pdf'
    WHEN substring(content FROM 1 FOR 3) = '\xffd8ff'::bytea THEN 'image/jpeg'
    WHEN substring(content FROM 1 FOR 8) = '\x89504e470d0a1a0a'::bytea THEN 'image/png'
    WHEN substring(content FROM 1 FOR 4) = '\x52494646'::bytea AND substring(content FROM 9 FOR 4) = '\x57454250'::bytea THEN 'image/webp'
  END)
);

COMMENT ON TABLE app.lease_paper_contracts IS
  'B001-S3b: recorded 3.0 paper contracts (contract evidence, B-001 retention). No update or delete path; never reached by the ID purge or the stage sweep.';
COMMENT ON TABLE app.lease_paper_contract_files IS
  'B001-S3b: files of a recorded 3.0 paper contract. Names, bytes and hashes live only here (no public.files row). No update or delete path.';
COMMENT ON TABLE app.lease_paper_staged_files IS
  'B001-S3b: files staged before 上傳 (not contract evidence). Removed by unstage, by record, or by the OFF-by-default stage sweep.';

ALTER TABLE app.lease_paper_staged_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.lease_paper_staged_files FORCE ROW LEVEL SECURITY;
ALTER TABLE app.lease_paper_contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.lease_paper_contracts FORCE ROW LEVEL SECURITY;
ALTER TABLE app.lease_paper_contract_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.lease_paper_contract_files FORCE ROW LEVEL SECURITY;
REVOKE ALL ON app.lease_paper_staged_files, app.lease_paper_contracts, app.lease_paper_contract_files
  FROM PUBLIC, anon, authenticated, service_role;

-- (2) Write guard. SECURITY INVOKER: inside a gateway current_user is the gateways' owner, which owns these tables; any
-- other role is refused. No GUC or caller value is consulted. The two record tables are never updated, deleted or
-- truncated by any role; staged rows may be deleted by the owner only (unstage, record, sweep).
CREATE FUNCTION app.b001s3b_paper_write_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_owner name;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(c.relowner) INTO v_owner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID;
  IF v_owner IS NULL OR current_user <> v_owner THEN
    RAISE EXCEPTION 'Paper contract data is protected' USING ERRCODE = '42501';
  END IF;
  IF TG_TABLE_NAME = 'lease_paper_staged_files' THEN
    IF TG_OP = 'UPDATE' OR TG_OP = 'TRUNCATE' THEN
      RAISE EXCEPTION 'Staged paper files cannot be changed' USING ERRCODE = '42501';
    END IF;
  ELSIF TG_OP <> 'INSERT' THEN
    -- Contract evidence (B-001 retention): no update, delete or truncate for any role. The leases FK has no cascade.
    RAISE EXCEPTION 'Paper contracts cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'INSERT' THEN NEW.created_at := pg_catalog.clock_timestamp(); END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b001s3b_paper_write_guard() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER b001s3b_paper_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.lease_paper_staged_files
  FOR EACH ROW EXECUTE FUNCTION app.b001s3b_paper_write_guard();
CREATE TRIGGER b001s3b_paper_write_guard_truncate BEFORE TRUNCATE ON app.lease_paper_staged_files
  FOR EACH STATEMENT EXECUTE FUNCTION app.b001s3b_paper_write_guard();
CREATE TRIGGER b001s3b_paper_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.lease_paper_contracts
  FOR EACH ROW EXECUTE FUNCTION app.b001s3b_paper_write_guard();
CREATE TRIGGER b001s3b_paper_write_guard_truncate BEFORE TRUNCATE ON app.lease_paper_contracts
  FOR EACH STATEMENT EXECUTE FUNCTION app.b001s3b_paper_write_guard();
CREATE TRIGGER b001s3b_paper_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.lease_paper_contract_files
  FOR EACH ROW EXECUTE FUNCTION app.b001s3b_paper_write_guard();
CREATE TRIGGER b001s3b_paper_write_guard_truncate BEFORE TRUNCATE ON app.lease_paper_contract_files
  FOR EACH STATEMENT EXECUTE FUNCTION app.b001s3b_paper_write_guard();

-- Archived ancestry (the B-004 guard_archived_lease_signed_pdf shape): no staged file or contract on an archived target.
CREATE FUNCTION app.b001s3b_paper_archive_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.leases l
      JOIN public.properties p ON p.org_id = l.org_id AND p.id = l.property_id
      JOIN public.units u ON u.org_id = l.org_id AND u.id = l.unit_id
      LEFT JOIN public.rooms r ON r.org_id = l.org_id AND r.id = l.target_room_id
     WHERE l.org_id = NEW.org_id AND l.id = NEW.lease_id
       AND (p.archived_at IS NOT NULL OR u.archived_at IS NOT NULL OR r.archived_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'archived lease cannot receive a paper contract' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b001s3b_paper_archive_guard() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER b001s3b_paper_archive_guard BEFORE INSERT ON app.lease_paper_staged_files
  FOR EACH ROW EXECUTE FUNCTION app.b001s3b_paper_archive_guard();
CREATE TRIGGER b001s3b_paper_archive_guard BEFORE INSERT ON app.lease_paper_contracts
  FOR EACH ROW EXECUTE FUNCTION app.b001s3b_paper_archive_guard();

-- (3) Private helpers (no application EXECUTE).
-- Flag: org paper_contract_v3 JSON true AND both brand flags. A missing org, key, null or non-boolean is OFF.
CREATE FUNCTION app.b001s3b_enabled(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT (o.feature_flags->'paper_contract_v3') IS NOT DISTINCT FROM 'true'::jsonb
                     FROM public.organizations o WHERE o.id = p_org), false)
     AND coalesce(app.org_brand_v3_effective(p_org), false)
$$;

-- Scope pins and env/live tuple (the app.b011_scope predicate). Pins only narrow: a mismatch refuses.
CREATE FUNCTION app.b001s3b_scope(p_org uuid, p_live uuid, p_env text) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL
    OR current_setting('app.active_org_id', true) IS DISTINCT FROM p_org::text
    OR current_setting('app.env', true) IS DISTINCT FROM p_env
    OR NOT EXISTS (
      SELECT 1 FROM public.organizations o
        JOIN public.organizations live ON live.id = p_live AND live.environment = 'live' AND live.live_org_id IS NULL
       WHERE o.id = p_org AND o.environment::text = p_env
         AND ((p_env = 'live' AND o.id = p_live AND o.live_org_id IS NULL)
           OR (p_env = 'sandbox' AND o.live_org_id = p_live))) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
END $$;

-- The acting user of a live session row; auth.uid() can only narrow (it must equal the session's user).
CREATE FUNCTION app.b001s3b_session_actor(p_session uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_actor uuid;
BEGIN
  SELECT s.user_id INTO v_actor FROM public.auth_sessions s
   WHERE s.id = p_session AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp();
  IF v_actor IS NULL OR v_actor IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN v_actor;
END $$;

-- Staff authority rows (already locked by the caller where it writes): native admin or manager of the live org, active,
-- not paused, and a live session of that user. Any failure raises 42501. Returns the native role.
CREATE FUNCTION app.b001s3b_staff_recheck(p_live uuid, p_session uuid, p_actor uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE sess record; mem record;
BEGIN
  SELECT s.user_id, s.revoked_at, s.expires_at INTO sess FROM public.auth_sessions s WHERE s.id = p_session;
  SELECT m.role::text AS role, m.status::text AS status INTO mem FROM public.org_members m WHERE m.org_id = p_live AND m.user_id = p_actor;
  IF sess.user_id IS NULL OR sess.user_id IS DISTINCT FROM p_actor OR sess.revoked_at IS NOT NULL
    OR NOT (sess.expires_at > clock_timestamp())
    OR mem.role IS NULL OR mem.role NOT IN ('admin', 'manager')
    OR NOT (mem.status = 'active' AND NOT app.b056_member_paused(p_live, p_actor)) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN mem.role;
END $$;

-- Staff admission for writers, called after every business lock of the gateway. NULL = paper_contract_v3 OFF.
CREATE FUNCTION app.b001s3b_admit(p_org uuid, p_live uuid, p_env text, p_session uuid, OUT actor uuid, OUT native_role text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.b001s3b_scope(p_org, p_live, p_env);
  IF NOT app.b001s3b_enabled(p_org) THEN actor := NULL; native_role := NULL; RETURN; END IF;
  actor := app.b001s3b_session_actor(p_session);
  IF app.b056_member_paused(p_live, actor) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  PERFORM public.b017_authorize(p_org, actor, p_session, 'leases.edit', false);
  -- Authority rows by key, FOR SHARE: a concurrent revocation or membership change waits for this transaction.
  PERFORM 1 FROM public.auth_sessions s WHERE s.id = p_session FOR SHARE;
  PERFORM 1 FROM public.org_members m WHERE m.org_id = p_live AND m.user_id = actor FOR SHARE;
  native_role := app.b001s3b_staff_recheck(p_live, p_session, actor);
END $$;

-- Today in the organization's timezone; NULL when the zone is not a known name (callers refuse).
CREATE FUNCTION app.b001s3b_org_today(p_org uuid) RETURNS date
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date
    FROM public.organizations o
   WHERE o.id = p_org AND EXISTS (SELECT 1 FROM pg_timezone_names z WHERE z.name = o.timezone)
$$;

-- An online signing is open (D6, Round 15 OQ-7): any version of the lease in draft / sent / partially_signed that has
-- not expired. A halted signing keeps its sent / partially_signed status, so it is open until voided or expired.
-- Expiry is S3a's esign_versions.sign_by; before S3a the column does not exist and every pending version is open.
-- The branch that names sign_by is only planned when the column exists, so the same body works in either merge order.
CREATE FUNCTION app.b001s3b_online_open(p_org uuid, p_lease uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
              WHERE a.attrelid = 'public.esign_versions'::regclass AND a.attname = 'sign_by' AND NOT a.attisdropped) THEN
    RETURN EXISTS (SELECT 1 FROM public.esign_versions v JOIN public.esign_cases c ON c.id = v.case_id
                    WHERE c.org_id = p_org AND c.lease_id = p_lease
                      AND v.status IN ('draft', 'sent', 'partially_signed')
                      AND (v.sign_by IS NULL OR v.sign_by > clock_timestamp()));
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.esign_versions v JOIN public.esign_cases c ON c.id = v.case_id
                  WHERE c.org_id = p_org AND c.lease_id = p_lease
                    AND v.status IN ('draft', 'sent', 'partially_signed'));
END $$;

-- The lease is already signed: a 3.0 paper contract, a legacy B-004 row, or esign_status fully_signed.
CREATE FUNCTION app.b001s3b_lease_signed(p_org uuid, p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.lease_paper_contracts p WHERE p.org_id = p_org AND p.lease_id = p_lease)
      OR EXISTS (SELECT 1 FROM public.lease_signed_pdfs s WHERE s.org_id = p_org AND s.lease_id = p_lease)
      OR EXISTS (SELECT 1 FROM public.leases l WHERE l.org_id = p_org AND l.id = p_lease AND l.esign_status::text = 'fully_signed')
$$;

-- Persona admission for readers (DB facts only). Returns true when p_actor may read paper data of the lease as p_persona.
CREATE FUNCTION app.b001s3b_reader_ok(p_org uuid, p_live uuid, p_session uuid, p_actor uuid, p_persona text, p_lease uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_today date;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.leases l WHERE l.org_id = p_org AND l.id = p_lease) THEN RETURN false; END IF;
  IF p_persona = 'staff' THEN
    BEGIN
      PERFORM public.b017_authorize(p_org, p_actor, p_session, 'leases.edit', false);
      PERFORM app.b001s3b_staff_recheck(p_live, p_session, p_actor);
    EXCEPTION WHEN insufficient_privilege THEN RETURN false;
    END;
    RETURN true;
  END IF;
  IF p_persona NOT IN ('tenant', 'owner') THEN RETURN false; END IF;
  -- A staff session is not a portal session: an active staff member of the live org never reads as tenant or owner.
  IF EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = p_live AND m.user_id = p_actor AND m.status = 'active') THEN
    RETURN false;
  END IF;
  IF p_persona = 'tenant' THEN
    RETURN EXISTS (SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
                    WHERE lp.org_id = p_org AND lp.lease_id = p_lease AND lp.role::text IN ('primary', 'co_tenant')
                      AND c.user_id = p_actor AND c.is_tenant AND c.archived_at IS NULL);
  END IF;
  v_today := app.b001s3b_org_today(p_org);
  IF v_today IS NULL THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM public.leases l
                   JOIN public.property_owners po ON po.org_id = l.org_id AND po.property_id = l.property_id
                   JOIN public.contacts c ON c.org_id = po.org_id AND c.id = po.owner_contact_id
                  WHERE l.org_id = p_org AND l.id = p_lease AND c.user_id = p_actor AND c.is_owner AND c.archived_at IS NULL
                    AND po.effective_from <= v_today AND (po.effective_to IS NULL OR po.effective_to > v_today));
END $$;

-- Mime from the leading bytes; NULL for anything else.
CREATE FUNCTION app.b001s3b_mime(p_bytes bytea) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN substring(p_bytes FROM 1 FOR 4) = '\x25504446'::bytea THEN 'application/pdf'
    WHEN substring(p_bytes FROM 1 FOR 3) = '\xffd8ff'::bytea THEN 'image/jpeg'
    WHEN substring(p_bytes FROM 1 FOR 8) = '\x89504e470d0a1a0a'::bytea THEN 'image/png'
    WHEN substring(p_bytes FROM 1 FOR 4) = '\x52494646'::bytea AND substring(p_bytes FROM 9 FOR 4) = '\x57454250'::bytea THEN 'image/webp'
  END
$$;

REVOKE ALL ON FUNCTION app.b001s3b_enabled(uuid), app.b001s3b_scope(uuid, uuid, text), app.b001s3b_session_actor(uuid),
  app.b001s3b_staff_recheck(uuid, uuid, uuid), app.b001s3b_admit(uuid, uuid, text, uuid), app.b001s3b_org_today(uuid),
  app.b001s3b_online_open(uuid, uuid), app.b001s3b_lease_signed(uuid, uuid),
  app.b001s3b_reader_ok(uuid, uuid, uuid, uuid, text, uuid), app.b001s3b_mime(bytea)
  FROM PUBLIC, anon, authenticated, service_role;

-- (4) Gateways (service_role EXECUTE only).
-- Stage one file (the R14 dialog's 「已上傳」 rows). The mime is derived from the bytes, never taken from the caller.
CREATE FUNCTION app.b001s3b_paper_stage(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
  p_name text, p_bytes bytea)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE a record; v_lease uuid; v_mime text; v_sha text; v_prior app.lease_paper_staged_files; v_count integer; v_id uuid; v_uploader uuid;
BEGIN
  IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b001s3b/request/' || p_org::text || '/' || p_request::text, 0)); END IF;
  PERFORM 1 FROM public.organizations o WHERE o.id = p_org FOR SHARE;
  SELECT l.id INTO v_lease FROM public.leases l WHERE l.org_id = p_org AND l.id = p_lease FOR KEY SHARE;
  -- One counter per (lease, uploader), so the 20-file limit holds under concurrent stages. Lock target only: the session's
  -- user; admission below decides (all business locks precede it).
  SELECT s.user_id INTO v_uploader FROM public.auth_sessions s WHERE s.id = p_session;
  PERFORM pg_advisory_xact_lock(hashtextextended('b001s3b/stage/' || p_org::text || '/' || coalesce(p_lease::text, '') || '/' || coalesce(v_uploader::text, ''), 0));
  SELECT * INTO a FROM app.b001s3b_admit(p_org, p_live, p_env, p_session);
  IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
  IF a.actor IS DISTINCT FROM v_uploader THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  IF p_request IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
  IF v_lease IS NULL THEN RETURN '{"status":"not_found"}'::jsonb; END IF;
  v_sha := CASE WHEN p_bytes IS NULL THEN NULL ELSE encode(sha256(p_bytes), 'hex') END;
  SELECT * INTO v_prior FROM app.lease_paper_staged_files s WHERE s.org_id = p_org AND s.request_id = p_request;
  IF FOUND THEN
    IF v_prior.lease_id = p_lease AND v_prior.uploaded_by = a.actor AND v_prior.sha256 = v_sha AND v_prior.file_name = p_name THEN
      PERFORM app.b001s3b_staff_recheck(p_live, p_session, a.actor);
      RETURN jsonb_build_object('status', 'saved', 'stagedId', v_prior.id, 'replayed', true);
    END IF;
    RETURN '{"status":"conflict"}'::jsonb;
  END IF;
  v_mime := app.b001s3b_mime(p_bytes);
  IF p_bytes IS NULL OR octet_length(p_bytes) NOT BETWEEN 1 AND 8388608 OR v_mime IS NULL
    OR p_name IS NULL OR char_length(p_name) NOT BETWEEN 1 AND 255 OR p_name ~ '[[:cntrl:]/\\]' THEN
    RETURN '{"status":"invalid"}'::jsonb;
  END IF;
  IF app.b001s3b_lease_signed(p_org, p_lease) THEN RETURN '{"status":"signed"}'::jsonb; END IF;
  IF app.b001s3b_online_open(p_org, p_lease) THEN RETURN '{"status":"open"}'::jsonb; END IF;
  SELECT count(*) INTO v_count FROM app.lease_paper_staged_files s
   WHERE s.org_id = p_org AND s.lease_id = p_lease AND s.uploaded_by = a.actor;
  IF v_count >= 20 THEN RETURN '{"status":"limit"}'::jsonb; END IF;
  INSERT INTO app.lease_paper_staged_files (org_id, lease_id, uploaded_by, session_id, request_id, file_name, mime_type, size_bytes, sha256, content)
  VALUES (p_org, p_lease, a.actor, p_session, p_request, p_name, v_mime, octet_length(p_bytes), v_sha, p_bytes)
  RETURNING id INTO v_id;
  PERFORM app.b001s3b_staff_recheck(p_live, p_session, a.actor);
  RETURN jsonb_build_object('status', 'saved', 'stagedId', v_id, 'mime', v_mime, 'size', octet_length(p_bytes), 'replayed', false);
END $$;

-- 「移除」: the caller's own staged file only.
CREATE FUNCTION app.b001s3b_paper_unstage(p_org uuid, p_live uuid, p_env text, p_session uuid, p_lease uuid, p_staged uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE a record; v_id uuid;
BEGIN
  IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM public.organizations o WHERE o.id = p_org FOR SHARE;
  SELECT s.id INTO v_id FROM app.lease_paper_staged_files s WHERE s.org_id = p_org AND s.lease_id = p_lease AND s.id = p_staged FOR UPDATE;
  SELECT * INTO a FROM app.b001s3b_admit(p_org, p_live, p_env, p_session);
  IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
  DELETE FROM app.lease_paper_staged_files s
   WHERE s.org_id = p_org AND s.lease_id = p_lease AND s.id = v_id AND s.uploaded_by = a.actor
  RETURNING s.id INTO v_id;
  PERFORM app.b001s3b_staff_recheck(p_live, p_session, a.actor);
  IF v_id IS NULL THEN RETURN '{"status":"not_found"}'::jsonb; END IF;
  RETURN '{"status":"removed"}'::jsonb;
END $$;

-- 「上傳」 (MGT-158-AC5): record the paper contract from the caller's staged files, in the given order.
-- Caller order (TS, same transaction): archive advisory locks → this gateway (lease row lock) → activation → recheck.
CREATE FUNCTION app.b001s3b_paper_record(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
  p_signed_on date, p_staged uuid[])
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE a record; v_lease uuid; v_prior app.lease_paper_contracts; v_today date; v_n integer; v_found integer; v_id uuid;
  v_digest text; v_sizes jsonb;
BEGIN
  IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b001s3b/request/' || p_org::text || '/' || p_request::text, 0)); END IF;
  -- The org row FOR SHARE (a flag change waits for this call), then the lease row: every e-sign version write locks it
  -- (a_b001_parent_before_version), so record and send serialise.
  PERFORM 1 FROM public.organizations o WHERE o.id = p_org FOR SHARE;
  SELECT l.id INTO v_lease FROM public.leases l WHERE l.org_id = p_org AND l.id = p_lease FOR UPDATE;
  PERFORM 1 FROM app.lease_paper_staged_files s
   WHERE s.org_id = p_org AND s.lease_id = p_lease AND s.id = ANY (coalesce(p_staged, ARRAY[]::uuid[])) ORDER BY s.id FOR UPDATE;
  SELECT * INTO a FROM app.b001s3b_admit(p_org, p_live, p_env, p_session);
  IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
  IF p_request IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
  SELECT * INTO v_prior FROM app.lease_paper_contracts p WHERE p.org_id = p_org AND p.request_id = p_request;
  IF FOUND THEN
    IF v_prior.lease_id = p_lease AND v_prior.uploaded_by = a.actor AND v_prior.signed_on = p_signed_on
      AND v_prior.source_staged_ids = p_staged THEN
      PERFORM app.b001s3b_staff_recheck(p_live, p_session, a.actor);
      RETURN jsonb_build_object('status', 'saved', 'contractId', v_prior.id, 'replayed', true);
    END IF;
    RETURN '{"status":"conflict"}'::jsonb;
  END IF;
  IF v_lease IS NULL THEN RETURN '{"status":"not_found"}'::jsonb; END IF;
  v_today := app.b001s3b_org_today(p_org);
  IF p_signed_on IS NULL OR v_today IS NULL OR p_signed_on > v_today OR p_signed_on < DATE '1900-01-01' THEN
    RETURN '{"status":"invalid"}'::jsonb;
  END IF;
  IF app.b001s3b_lease_signed(p_org, p_lease) THEN RETURN '{"status":"signed"}'::jsonb; END IF;
  IF app.b001s3b_online_open(p_org, p_lease) THEN RETURN '{"status":"open"}'::jsonb; END IF;
  v_n := coalesce(cardinality(p_staged), 0);
  IF v_n NOT BETWEEN 1 AND 20 OR array_position(p_staged, NULL) IS NOT NULL
    OR (SELECT count(DISTINCT x) FROM unnest(p_staged) x) <> v_n THEN
    RETURN '{"status":"invalid"}'::jsonb;
  END IF;
  SELECT count(*) INTO v_found FROM app.lease_paper_staged_files s
   WHERE s.org_id = p_org AND s.lease_id = p_lease AND s.uploaded_by = a.actor AND s.id = ANY (p_staged);
  IF v_found <> v_n THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
  SELECT encode(sha256(convert_to(string_agg(s.sha256, ',' ORDER BY x.ord), 'UTF8')), 'hex'),
         jsonb_agg(s.size_bytes ORDER BY x.ord)
    INTO v_digest, v_sizes
    FROM unnest(p_staged) WITH ORDINALITY x(id, ord) JOIN app.lease_paper_staged_files s ON s.id = x.id;
  INSERT INTO app.lease_paper_contracts (org_id, lease_id, signed_on, uploaded_by, request_id, source_staged_ids, file_count, digest)
  VALUES (p_org, p_lease, p_signed_on, a.actor, p_request, p_staged, v_n, v_digest)
  RETURNING id INTO v_id;
  INSERT INTO app.lease_paper_contract_files (org_id, contract_id, position, file_name, mime_type, size_bytes, sha256, content)
  SELECT p_org, v_id, x.ord, s.file_name, s.mime_type, s.size_bytes, s.sha256, s.content
    FROM unnest(p_staged) WITH ORDINALITY x(id, ord) JOIN app.lease_paper_staged_files s ON s.id = x.id
   ORDER BY x.ord;
  DELETE FROM app.lease_paper_staged_files s WHERE s.org_id = p_org AND s.id = ANY (p_staged);
  -- Audit without file names or hashes (B-004 reason_no_pii lesson; S3B-R01).
  INSERT INTO public.audit_log (org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, new_row, request_id, occurred_at)
  VALUES (p_org, a.actor, a.native_role, 'lease_paper_contracts', v_id::text, 'insert', 'paper_contract_recorded',
    jsonb_build_object('leaseId', p_lease, 'contractId', v_id, 'fileCount', v_n, 'sizes', v_sizes,
      'signedOn', p_signed_on), p_request::text, clock_timestamp());
  PERFORM app.b001s3b_staff_recheck(p_live, p_session, a.actor);
  -- File ids and sizes for the caller's usage events (service_role has no grant on these tables).
  RETURN jsonb_build_object('status', 'saved', 'contractId', v_id, 'replayed', false,
    'recordedAt', (SELECT p.created_at FROM app.lease_paper_contracts p WHERE p.id = v_id),
    'files', (SELECT jsonb_agg(jsonb_build_object('id', f.id, 'size', f.size_bytes) ORDER BY f.position)
                FROM app.lease_paper_contract_files f WHERE f.org_id = p_org AND f.contract_id = v_id));
END $$;

-- (5) Readers (service_role EXECUTE only). Persona from DB facts (app.b001s3b_reader_ok); any denial is not_found.
CREATE FUNCTION app.b001s3b_paper_view(p_org uuid, p_live uuid, p_env text, p_session uuid, p_persona text, p_lease uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE v_actor uuid; v_contract jsonb; v_legacy jsonb;
BEGIN
  PERFORM app.b001s3b_scope(p_org, p_live, p_env);
  v_actor := app.b001s3b_session_actor(p_session);
  IF NOT app.b001s3b_enabled(p_org) THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
  IF NOT app.b001s3b_reader_ok(p_org, p_live, p_session, v_actor, p_persona, p_lease) THEN RETURN '{"status":"not_found"}'::jsonb; END IF;
  SELECT jsonb_build_object('id', p.id, 'signedOn', p.signed_on, 'uploadedAt', p.created_at,
           'uploadedBy', jsonb_build_object('id', p.uploaded_by,
             'name', (SELECT pr.display_name FROM public.profiles pr WHERE pr.id = p.uploaded_by)),
           'files', (SELECT jsonb_agg(jsonb_build_object('id', f.id, 'name', f.file_name, 'mime', f.mime_type, 'size', f.size_bytes)
                                      ORDER BY f.position)
                       FROM app.lease_paper_contract_files f WHERE f.org_id = p.org_id AND f.contract_id = p.id))
    INTO v_contract
    FROM app.lease_paper_contracts p WHERE p.org_id = p_org AND p.lease_id = p_lease;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', 'signed-lease-' || s.id::text || '.pdf',
           'uploadedAt', s.created_at, 'size', octet_length(s.content)) ORDER BY s.created_at, s.id), '[]'::jsonb)
    INTO v_legacy
    FROM public.lease_signed_pdfs s WHERE s.org_id = p_org AND s.lease_id = p_lease;
  RETURN jsonb_build_object('status', 'ok', 'contract', v_contract, 'legacy', v_legacy);
END $$;

CREATE FUNCTION app.b001s3b_paper_file(p_org uuid, p_live uuid, p_env text, p_session uuid, p_persona text, p_lease uuid, p_file uuid)
RETURNS TABLE (status text, file_name text, mime_type text, content bytea)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE v_actor uuid;
BEGIN
  PERFORM app.b001s3b_scope(p_org, p_live, p_env);
  v_actor := app.b001s3b_session_actor(p_session);
  IF NOT app.b001s3b_enabled(p_org) THEN RETURN QUERY SELECT 'disabled'::text, NULL::text, NULL::text, NULL::bytea; RETURN; END IF;
  IF p_file IS NULL OR NOT app.b001s3b_reader_ok(p_org, p_live, p_session, v_actor, p_persona, p_lease) THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text, NULL::bytea; RETURN;
  END IF;
  RETURN QUERY
    SELECT 'ok'::text, f.file_name, f.mime_type, f.content
      FROM app.lease_paper_contract_files f JOIN app.lease_paper_contracts p ON p.org_id = f.org_id AND p.id = f.contract_id
     WHERE f.org_id = p_org AND p.lease_id = p_lease AND f.id = p_file
    UNION ALL
    SELECT 'ok'::text, 'signed-lease-' || s.id::text || '.pdf', 'application/pdf', s.content
      FROM public.lease_signed_pdfs s WHERE s.org_id = p_org AND s.lease_id = p_lease AND s.id = p_file;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text, NULL::bytea; END IF;
END $$;

-- (6) Stage sweep (P16 / P56; S3-R21). platform_settings key paper_stage_sweep: absent or enabled not JSON true = OFF.
-- dry_run counts expired staged rows (older than 24 h) and deletes nothing. Deleting needs the setting's mode 'delete'
-- AND p_mode 'delete'. Never touches the record tables. Counts only, no names or lease ids.
CREATE FUNCTION app.b001s3b_paper_stage_sweep(p_mode text, p_limit integer DEFAULT 500)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE v_setting jsonb; v_mode text; v_n integer;
BEGIN
  SELECT p.value INTO v_setting FROM public.platform_settings p WHERE p.key = 'paper_stage_sweep';
  IF v_setting IS NULL OR jsonb_typeof(v_setting) <> 'object' OR (v_setting->'enabled') IS DISTINCT FROM 'true'::jsonb THEN
    RETURN '{"disabled":true}'::jsonb;
  END IF;
  v_mode := v_setting->>'mode';
  IF v_mode IS DISTINCT FROM 'dry_run' AND v_mode IS DISTINCT FROM 'delete' THEN RETURN '{"disabled":true}'::jsonb; END IF;
  IF v_mode = 'delete' AND p_mode = 'delete' THEN
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN RAISE EXCEPTION 'Invalid sweep limit' USING ERRCODE = '22023'; END IF;
    WITH doomed AS (
      SELECT s.id FROM app.lease_paper_staged_files s
       WHERE s.created_at < clock_timestamp() - interval '24 hours'
       ORDER BY s.created_at, s.id LIMIT p_limit FOR UPDATE SKIP LOCKED)
    DELETE FROM app.lease_paper_staged_files s USING doomed WHERE s.id = doomed.id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN jsonb_build_object('mode', 'delete', 'deleted', v_n);
  END IF;
  SELECT count(*) INTO v_n FROM app.lease_paper_staged_files s WHERE s.created_at < clock_timestamp() - interval '24 hours';
  RETURN jsonb_build_object('mode', 'dry_run', 'wouldDelete', v_n);
END $$;

REVOKE ALL ON FUNCTION
  app.b001s3b_paper_stage(uuid, uuid, text, uuid, uuid, uuid, text, bytea),
  app.b001s3b_paper_unstage(uuid, uuid, text, uuid, uuid, uuid),
  app.b001s3b_paper_record(uuid, uuid, text, uuid, uuid, uuid, date, uuid[]),
  app.b001s3b_paper_view(uuid, uuid, text, uuid, text, uuid),
  app.b001s3b_paper_file(uuid, uuid, text, uuid, text, uuid, uuid),
  app.b001s3b_paper_stage_sweep(text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  app.b001s3b_paper_stage(uuid, uuid, text, uuid, uuid, uuid, text, bytea),
  app.b001s3b_paper_unstage(uuid, uuid, text, uuid, uuid, uuid),
  app.b001s3b_paper_record(uuid, uuid, text, uuid, uuid, uuid, date, uuid[]),
  app.b001s3b_paper_view(uuid, uuid, text, uuid, text, uuid),
  app.b001s3b_paper_file(uuid, uuid, text, uuid, text, uuid, uuid),
  app.b001s3b_paper_stage_sweep(text, integer)
  TO service_role;

-- (7) The legacy table is closed on 3.0 orgs (S3-R12). Covers the authenticated team_insert policy, service_role and
-- both app writers (uploadSignedLeasePdf, insertPaperLeaseVersion). Orgs without both brand flags are untouched.
CREATE FUNCTION app.b001s3b_v3_paper_closed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF app.org_brand_v3_effective(NEW.org_id) THEN
    RAISE EXCEPTION 'Use the 3.0 paper path' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b001s3b_v3_paper_closed() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER b001s3b_v3_paper_closed BEFORE INSERT ON public.lease_signed_pdfs
  FOR EACH ROW EXECUTE FUNCTION app.b001s3b_v3_paper_closed();

-- (8) Paper is final (MGT-158-AC11): no new e-sign version (v2 or v3) on a lease with a recorded 3.0 paper contract, or,
-- on a 3.0 org, with a legacy lease_signed_pdfs row. Other orgs' legacy behaviour is unchanged. Fires after
-- a_b001_parent_before_version (trigger name order), which has locked the lease row.
CREATE FUNCTION app.b001s3b_paper_final() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_org uuid; v_lease uuid;
BEGIN
  SELECT c.org_id, c.lease_id INTO v_org, v_lease FROM public.esign_cases c WHERE c.id = NEW.case_id;
  IF EXISTS (SELECT 1 FROM app.lease_paper_contracts p WHERE p.org_id = v_org AND p.lease_id = v_lease)
    -- On a 3.0 org a legacy B-004 row is 已簽約（紙本） too (MGT-158-AC14), whatever the version type (S3B-R02).
    OR (app.org_brand_v3_effective(v_org)
        AND EXISTS (SELECT 1 FROM public.lease_signed_pdfs s WHERE s.org_id = v_org AND s.lease_id = v_lease)) THEN
    RAISE EXCEPTION 'Paper contract recorded' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b001s3b_paper_final() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER b001s3b_paper_final BEFORE INSERT ON public.esign_versions
  FOR EACH ROW EXECUTE FUNCTION app.b001s3b_paper_final();

COMMIT;
