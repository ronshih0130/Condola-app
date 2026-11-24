-- FILE: supabase/migrations/20261124110000_b001_s3a_esign.sql
-- B-001 slice B001-S3a: the 3.0 e-sign back end (Ron PR-075 split). Design: condola-hub
-- 20-build/receipts/b001-s3a/design-note-r1.md + design-note-r2.md (Codex design r1 FAIL, r2 PASS).
-- Stories: MGT-158-AC1…AC19, TEN-60-AC1…AC8, OWN-37-AC1…AC4 (Rounds 14, 15, 18, 19).
--
-- What changes:
--   * esign_versions.signing_pair (company_tenant | owner_tenant; DB default kept for pre-S3a workers, P6) and
--     esign_versions.sign_by (real expiry). esign_signers: party_role gains 'company', email nullable (3.0 signers
--     with a linked LINE identity only), identity_method (email | line).
--   * New triggers after the existing guards (name order): esign_version_v3_guard, esign_signer_v3_guard,
--     esign_signer_v3_bound (deferred), esign_image_v3_guard. They enforce the 3.0 rules: pair/state binds,
--     parallel only, one OPEN signing per lease (every version; open = pending status and not expired), no 3.0
--     send on a signed or paper lease, composition at send (every current primary/co_tenant tenant and, for
--     owner_tenant, every current owner, as a signer or a pending entry), pending entries immutable except whole
--     removal by a bind, expiry freeze, completion shape, signer eligibility and email/identity binds, company
--     re-check and the session-user bind at signing.
--   * One marked edit each to esign_version_guard (the owner-AND-tenant clause applies to legacy versions) and
--     esign_child_guard (the lazy-bind exception to "Signers can only be added to drafts").
--   * The self-signer branch of app.esign_can_read / esign_can_read_version / esign_audit_summary is limited to
--     tenant and owner rows: a company signer reads only as current management (S3A-R02).
-- No flag, row or outbound change. Every new function: SECURITY DEFINER, pinned search_path, no client EXECUTE.
-- Sorts after 20261124100000_b001_s3_bell.sql (S3-bell, whose writers S3a calls).

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Preflight (fail closed): the replaced bodies are the ones this migration was written from, the party_role CHECK
-- is the core one, and the S3-flags / B-056 / S3-bell objects S3a relies on exist.
DO $pre$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.esign_version_guard()'::regprocedure) IS DISTINCT FROM '92c497206731383b5760ad603fc411e3' THEN RAISE EXCEPTION 'B001-S3a preflight: % changed', 'public.esign_version_guard()'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.esign_child_guard()'::regprocedure) IS DISTINCT FROM '12130e441edd1f92fffd9183aa3c876d' THEN RAISE EXCEPTION 'B001-S3a preflight: % changed', 'public.esign_child_guard()'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'app.esign_can_read(uuid)'::regprocedure) IS DISTINCT FROM '534c8ac9b7998227e2452b1669e9253d' THEN RAISE EXCEPTION 'B001-S3a preflight: % changed', 'app.esign_can_read(uuid)'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'app.esign_can_read_version(uuid)'::regprocedure) IS DISTINCT FROM '70dc9ab6ee85c0b50484563332957c2b' THEN RAISE EXCEPTION 'B001-S3a preflight: % changed', 'app.esign_can_read_version(uuid)'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'app.esign_audit_summary(uuid)'::regprocedure) IS DISTINCT FROM 'bd6594367c74c1cecaf5333ea3121bce' THEN RAISE EXCEPTION 'B001-S3a preflight: % changed', 'app.esign_audit_summary(uuid)'; END IF;
  IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.esign_signers'::regclass
        AND conname = 'esign_signers_party_role_check') IS DISTINCT FROM
     'CHECK ((party_role = ANY (ARRAY[''owner''::text, ''tenant''::text])))' THEN
    RAISE EXCEPTION 'B001-S3a preflight: esign_signers_party_role_check changed';
  END IF;
  PERFORM 'app.org_brand_v3_effective(uuid)'::regprocedure, 'app.b056_member_paused(uuid,uuid)'::regprocedure,
    'app.b017_effective(uuid,uuid)'::regprocedure, 'app.b033_selected_channel(uuid)'::regprocedure,
    'app.b001s3_bell_signer(uuid,uuid,uuid)'::regprocedure, 'app.b001s3_bell_halted(uuid,uuid,uuid)'::regprocedure;
END
$pre$;

-- Schema (design note r1 §2).
ALTER TABLE public.esign_versions
  ADD COLUMN signing_pair text NOT NULL DEFAULT 'owner_tenant'
    CONSTRAINT esign_versions_signing_pair_check CHECK (signing_pair IN ('company_tenant','owner_tenant')),
  ADD COLUMN sign_by timestamptz;
ALTER TABLE public.esign_signers DROP CONSTRAINT esign_signers_party_role_check;
ALTER TABLE public.esign_signers ADD CONSTRAINT esign_signers_party_role_check
  CHECK (party_role IN ('owner','tenant','company'));
ALTER TABLE public.esign_signers ALTER COLUMN email DROP NOT NULL;
ALTER TABLE public.esign_signers ADD COLUMN identity_method text
  CONSTRAINT esign_signers_identity_method_check CHECK (identity_method IS NULL OR identity_method IN ('email','line'));
COMMENT ON COLUMN public.esign_versions.signing_pair IS
  'B001-S3a: company_tenant or owner_tenant. The default serves pre-S3a workers only (P6); 3.0 versions name it in state.signingPair.';
COMMENT ON COLUMN public.esign_versions.sign_by IS
  'B001-S3a: real expiry of a 3.0 signing (MGT-158-AC8); NULL for legacy versions. Mirrored in state.signBy.';
COMMENT ON COLUMN public.esign_signers.email_step_state IS
  'Identity step state (Email or LINE; method in identity_method; NULL method = legacy Email): pending, completed, failed. This describes a workflow step only.';
COMMENT ON COLUMN public.esign_signers.identity_method IS
  'B001-S3a: email or line, recorded when a 3.0 identity step completes (TEN-60-AC6, MGT-158-AC16).';
GRANT SELECT (signing_pair, sign_by) ON public.esign_versions TO authenticated;
GRANT SELECT (identity_method) ON public.esign_signers TO authenticated;

-- ---------------------------------------------------------------------------------------------
-- Helpers (SECURITY DEFINER, pinned search_path, no client EXECUTE). All membership, party and
-- owner facts below are DB facts read under the e-sign locks; none reads a session setting.
-- ---------------------------------------------------------------------------------------------

-- Staff EXCLUSION only (B-056 class staff_exclusion): a tenant or owner signer must not be an active
-- admin or manager of the case org (the lock.ts rule). No pause predicate: a paused member stays excluded.
CREATE FUNCTION app.b001s3a_staff_member(p_org uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(EXISTS (SELECT 1 FROM public.org_members m
    WHERE m.org_id = p_org AND m.user_id = p_user AND m.status = 'active' AND m.role IN ('admin','manager')), false)
$$;

-- The company signer (B-056 class predicate): an active, unpaused admin or manager of the case org whose
-- effective permissions include leases.edit (native when custom roles are off).
CREATE FUNCTION app.b001s3a_company_signer_ok(p_org uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(EXISTS (SELECT 1 FROM public.org_members m
    WHERE m.org_id = p_org AND m.user_id = p_user
      AND m.status = 'active' AND NOT app.b056_member_paused(m.org_id, m.user_id)
      AND m.role IN ('admin','manager'))
    AND coalesce(app.b017_effective(p_org, p_user) @> ARRAY['leases.edit']::text[], false), false)
$$;

-- Current tenant contacts of a lease (MGT-158-AC18): primary and co_tenant parties, contact not archived.
CREATE FUNCTION app.b001s3a_current_tenants(p_lease uuid)
RETURNS TABLE (contact_id uuid, user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT DISTINCT c.id, c.user_id
    FROM public.leases l
    JOIN public.lease_parties lp ON lp.lease_id = l.id AND lp.org_id = l.org_id
    JOIN public.contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
   WHERE l.id = p_lease AND lp.role IN ('primary','co_tenant') AND c.archived_at IS NULL
$$;

-- Current owner contacts of a lease's property (MGT-158-AC12, S3-R17): effective dates in the org timezone,
-- contact not archived. Same expression as the S3-bell owner recipient and b028_center_mark_commit.
CREATE FUNCTION app.b001s3a_current_owners(p_lease uuid)
RETURNS TABLE (contact_id uuid, user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT DISTINCT c.id, c.user_id
    FROM public.leases l
    JOIN public.organizations o ON o.id = l.org_id
    JOIN public.property_owners po ON po.property_id = l.property_id AND po.org_id = l.org_id
    JOIN public.contacts c ON c.id = po.owner_contact_id AND c.org_id = po.org_id
   WHERE l.id = p_lease AND c.archived_at IS NULL
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = o.timezone)
     AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
     AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)
$$;

-- A linked LINE identity on the org's selected channel (TEN-60-AC6 eligibility for a signer with no email).
CREATE FUNCTION app.b001s3a_line_linked(p_org uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(EXISTS (SELECT 1 FROM app.b033_line_identities i
    WHERE i.user_id = p_user AND i.status = 'linked'
      AND i.line_channel_id = app.b033_selected_channel(p_org)), false)
$$;

-- The two identity facts the 3.0 server needs to build a signer row exactly as esign_signer_v3_guard checks it: the
-- non-minted login email and whether a linked LINE identity exists. Read-only; EXECUTE for service_role only.
CREATE FUNCTION app.b001s3a_signer_facts(p_org uuid, p_user uuid)
RETURNS TABLE (login_email text, line_linked boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT (SELECT lower(u.email::text) FROM auth.users u WHERE u.id = p_user AND u.email IS NOT NULL
            AND lower(u.email::text) !~ '^portal-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@demo\.condola\.local$'),
         app.b001s3a_line_linked(p_org, p_user)
$$;

-- The bind exception (MGT-158-AC17 / AC19): a joined party may gain a signer row on a sent 3.0 version only
-- when the version's current state lists their contact as pending, the contact is still a current tenant or
-- owner contact linked to this user, the version is open (not halted, not expired) and the user is not staff.
CREATE FUNCTION app.b001s3a_bind_allowed(p_version uuid, p_user uuid, p_role text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((
    SELECT p_role IN ('tenant','owner')
       AND v.state->>'v3' = 'true'
       AND v.status IN ('sent','partially_signed')
       AND coalesce(v.state->'halted', 'null'::jsonb) = 'null'::jsonb
       AND v.sign_by IS NOT NULL AND v.sign_by > clock_timestamp()
       AND NOT app.b001s3a_staff_member(ec.org_id, p_user)
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(coalesce(v.state->'pendingSigners','[]'::jsonb)) p
          WHERE p->>'role' = p_role
            AND EXISTS (
              SELECT 1 FROM app.b001s3a_current_tenants(ec.lease_id) t
               WHERE p_role = 'tenant' AND t.contact_id::text = p->>'contactId' AND t.user_id = p_user
              UNION ALL
              SELECT 1 FROM app.b001s3a_current_owners(ec.lease_id) w
               WHERE p_role = 'owner' AND w.contact_id::text = p->>'contactId' AND w.user_id = p_user))
      FROM public.esign_versions v JOIN public.esign_cases ec ON ec.id = v.case_id
     WHERE v.id = p_version), false)
$$;

-- True when p_new is p_old with zero or more whole elements removed, order kept (pending entries never change).
CREATE FUNCTION app.b001s3a_pending_subsequence(p_old jsonb, p_new jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE i integer := 0; e jsonb; n integer;
BEGIN
  IF jsonb_typeof(p_old) <> 'array' OR jsonb_typeof(p_new) <> 'array' THEN RETURN false; END IF;
  n := jsonb_array_length(p_old);
  FOR e IN SELECT value FROM jsonb_array_elements(p_new) LOOP
    WHILE i < n AND (p_old->i) IS DISTINCT FROM e LOOP i := i + 1; END LOOP;
    IF i >= n THEN RETURN false; END IF;
    i := i + 1;
  END LOOP;
  RETURN true;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- esign_versions: 3.0 rules. Fires after esign_version_guard (name order); a_b001_parent_before_version
-- has already locked the lease row FOR UPDATE NOWAIT.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.b001s3a_esign_v3_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid; v_lease uuid; v_v3 boolean; v_pair text; v_bad boolean;
BEGIN
  SELECT ec.org_id, ec.lease_id INTO STRICT v_org, v_lease FROM public.esign_cases ec WHERE ec.id = NEW.case_id;
  v_v3 := (NEW.state->>'v3') IS NOT DISTINCT FROM 'true';
  v_pair := NEW.signing_pair;

  -- State binds (both operations).
  IF v_v3 THEN
    IF (NEW.state->>'signingPair') IS DISTINCT FROM v_pair OR (NEW.state->>'order') IS DISTINCT FROM 'parallel'
      OR NEW.sign_by IS NULL OR (NEW.state->>'signBy') IS NULL
      OR (NEW.state->>'signBy')::timestamptz IS DISTINCT FROM NEW.sign_by
      OR NEW.supersedes_version_id IS NOT NULL OR NEW.replacement_text IS NOT NULL
      -- Code r1 BLOCKING 1: every field the 3.0 checks read must be present with its JSON type (no NULL shortcut).
      OR jsonb_typeof(NEW.state->'pendingSigners') IS DISTINCT FROM 'array'
      OR jsonb_typeof(NEW.state->'signers') IS DISTINCT FROM 'array'
      OR jsonb_typeof(NEW.state->'signBy') IS DISTINCT FROM 'string'
      OR jsonb_typeof(NEW.state->'signingPair') IS DISTINCT FROM 'string'
      OR (NEW.state->'v3') IS DISTINCT FROM 'true'::jsonb
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.state->'pendingSigners') = 'array'
                   THEN NEW.state->'pendingSigners' ELSE '[]'::jsonb END) p
                  WHERE jsonb_typeof(p) IS DISTINCT FROM 'object' OR jsonb_typeof(p->'contactId') IS DISTINCT FROM 'string'
                     OR (p->>'role') NOT IN ('tenant','owner') OR jsonb_typeof(p->'documentCheckRequired') IS DISTINCT FROM 'boolean')
      OR (SELECT count(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.state->'pendingSigners') = 'array'
                   THEN NEW.state->'pendingSigners' ELSE '[]'::jsonb END) p) <>
         (SELECT count(DISTINCT p->>'contactId') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.state->'pendingSigners') = 'array'
                   THEN NEW.state->'pendingSigners' ELSE '[]'::jsonb END) p) THEN
      RAISE EXCEPTION 'Domain state mismatch' USING ERRCODE = '23514';
    END IF;
  ELSIF v_pair IS DISTINCT FROM 'owner_tenant' OR NEW.sign_by IS NOT NULL
    OR (NEW.state ? 'signingPair') OR (NEW.state ? 'pendingSigners') THEN
    -- A legacy version's state.signBy (if any) is ignored: only state.v3 versions carry a real expiry (sign_by).
    RAISE EXCEPTION 'Domain state mismatch' USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_v3 AND NOT app.org_brand_v3_effective(v_org) THEN
      RAISE EXCEPTION '3.0 signing unavailable' USING ERRCODE = '42501';
    END IF;
    -- One open signing per lease, for every version (open = pending status and not expired).
    IF EXISTS (
      SELECT 1 FROM public.esign_versions v JOIN public.esign_cases c ON c.id = v.case_id
       WHERE c.org_id = v_org AND c.lease_id = v_lease AND v.id <> NEW.id
         AND v.status IN ('draft','sent','partially_signed')
         AND (v.sign_by IS NULL OR v.sign_by > clock_timestamp())
    ) THEN
      RAISE EXCEPTION 'Online signing already open' USING ERRCODE = '23514';
    END IF;
    IF v_v3 THEN
      IF NEW.sign_by <= clock_timestamp() THEN
        RAISE EXCEPTION 'Signing deadline must be in the future' USING ERRCODE = '23514';
      END IF;
      IF EXISTS (SELECT 1 FROM public.esign_versions v JOIN public.esign_cases c ON c.id = v.case_id
                  WHERE c.org_id = v_org AND c.lease_id = v_lease AND v.status IN ('fully_signed','superseded')) THEN
        RAISE EXCEPTION 'Lease already signed' USING ERRCODE = '23514';
      END IF;
      IF EXISTS (SELECT 1 FROM public.lease_signed_pdfs p WHERE p.org_id = v_org AND p.lease_id = v_lease) THEN
        RAISE EXCEPTION 'Paper contract recorded' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NOT v_v3 THEN RETURN NEW; END IF;

  -- Expiry freeze: after sign_by only a void may change the row, and the state may change only for it.
  IF OLD.sign_by <= clock_timestamp() AND NEW.status <> 'voided' THEN
    RAISE EXCEPTION 'Signing expired' USING ERRCODE = '23514';
  END IF;

  -- Pending entries are immutable records: NEW is OLD with zero or more whole elements removed, in order. Each
  -- removed entry now has a signer row of its role, for its contact's user, carrying its contactId and
  -- documentCheckRequired (S3A-R03).
  IF jsonb_typeof(coalesce(OLD.state->'pendingSigners','[]'::jsonb)) <> 'array' OR NOT app.b001s3a_pending_subsequence(
       coalesce(OLD.state->'pendingSigners','[]'::jsonb), coalesce(NEW.state->'pendingSigners','[]'::jsonb))
    OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(coalesce(OLD.state->'pendingSigners','[]'::jsonb)) o
     WHERE NOT (coalesce(NEW.state->'pendingSigners','[]'::jsonb) @> jsonb_build_array(o))
       AND NOT EXISTS (SELECT 1 FROM public.esign_signers s JOIN public.contacts c
                         ON c.org_id = v_org AND c.id::text = o->>'contactId' AND c.user_id = s.id
                        WHERE s.version_id = NEW.id AND s.party_role = o->>'role'
                          AND s.state->>'contactId' = o->>'contactId'
                          AND (s.state->'documentCheckRequired') IS NOT DISTINCT FROM (o->'documentCheckRequired'))
  ) THEN
    RAISE EXCEPTION 'Domain state mismatch' USING ERRCODE = '23514';
  END IF;

  -- Composition at send (MGT-158-AC12 / AC17 / AC18 / AC19): every current tenant (and, for owner_tenant,
  -- every current owner) is a signer of that role or a pending entry; nobody else is.
  IF OLD.status = 'draft' AND NEW.status = 'sent' THEN
    v_bad := NOT EXISTS (SELECT 1 FROM app.b001s3a_current_tenants(v_lease))
      OR EXISTS (SELECT 1 FROM app.b001s3a_current_tenants(v_lease) t
                  WHERE NOT EXISTS (SELECT 1 FROM public.esign_signers s
                                     WHERE s.version_id = NEW.id AND s.party_role = 'tenant' AND s.id = t.user_id)
                    AND NOT (NEW.state->'pendingSigners' @> jsonb_build_array(jsonb_build_object('contactId', t.contact_id::text, 'role', 'tenant'))))
      OR EXISTS (SELECT 1 FROM public.esign_signers s WHERE s.version_id = NEW.id AND s.party_role = 'tenant'
                    AND NOT EXISTS (SELECT 1 FROM app.b001s3a_current_tenants(v_lease) t WHERE t.user_id = s.id))
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.state->'pendingSigners') p WHERE p->>'role' = 'tenant'
                    AND NOT EXISTS (SELECT 1 FROM app.b001s3a_current_tenants(v_lease) t WHERE t.contact_id::text = p->>'contactId'))
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.state->'pendingSigners') p WHERE p->>'role' NOT IN ('tenant','owner'));
    IF v_pair = 'owner_tenant' THEN
      v_bad := v_bad OR NOT EXISTS (SELECT 1 FROM app.b001s3a_current_owners(v_lease))
        OR EXISTS (SELECT 1 FROM app.b001s3a_current_owners(v_lease) w
                    WHERE NOT EXISTS (SELECT 1 FROM public.esign_signers s
                                       WHERE s.version_id = NEW.id AND s.party_role = 'owner' AND s.id = w.user_id)
                      AND NOT (NEW.state->'pendingSigners' @> jsonb_build_array(jsonb_build_object('contactId', w.contact_id::text, 'role', 'owner'))))
        OR EXISTS (SELECT 1 FROM public.esign_signers s WHERE s.version_id = NEW.id AND s.party_role = 'owner'
                      AND NOT EXISTS (SELECT 1 FROM app.b001s3a_current_owners(v_lease) w WHERE w.user_id = s.id))
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.state->'pendingSigners') p WHERE p->>'role' = 'owner'
                      AND NOT EXISTS (SELECT 1 FROM app.b001s3a_current_owners(v_lease) w WHERE w.contact_id::text = p->>'contactId'))
        OR EXISTS (SELECT 1 FROM public.esign_signers s WHERE s.version_id = NEW.id AND s.party_role = 'company');
    ELSE
      v_bad := v_bad
        OR (SELECT count(*) FROM public.esign_signers s WHERE s.version_id = NEW.id AND s.party_role = 'company') <> 1
        OR EXISTS (SELECT 1 FROM public.esign_signers s WHERE s.version_id = NEW.id AND s.party_role = 'owner')
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.state->'pendingSigners') p WHERE p->>'role' = 'owner');
    END IF;
    IF v_bad THEN RAISE EXCEPTION 'Both parties must sign' USING ERRCODE = '23514'; END IF;
  END IF;

  -- Completion: nobody pending, the pair's shape, before the deadline (checked above).
  IF NEW.status = 'fully_signed' AND OLD.status <> 'fully_signed' THEN
    IF jsonb_array_length(coalesce(NEW.state->'pendingSigners','[]'::jsonb)) <> 0
      OR NOT EXISTS (SELECT 1 FROM public.esign_signers s WHERE s.version_id = NEW.id AND s.party_role = 'tenant')
      OR (v_pair = 'owner_tenant' AND (
            NOT EXISTS (SELECT 1 FROM public.esign_signers s WHERE s.version_id = NEW.id AND s.party_role = 'owner')
         OR EXISTS (SELECT 1 FROM public.esign_signers s WHERE s.version_id = NEW.id AND s.party_role = 'company')))
      OR (v_pair = 'company_tenant' AND (
            (SELECT count(*) FROM public.esign_signers s WHERE s.version_id = NEW.id AND s.party_role = 'company') <> 1
         OR EXISTS (SELECT 1 FROM public.esign_signers s WHERE s.version_id = NEW.id AND s.party_role = 'owner'))) THEN
      RAISE EXCEPTION 'Both parties must sign' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- esign_signers: 3.0 eligibility and identity binds. Fires after esign_signer_guard (name order).
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.b001s3a_esign_v3_signer() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v public.esign_versions; v_org uuid; v_lease uuid; v_methods jsonb; v_want jsonb; v_login text;
BEGIN
  SELECT * INTO STRICT v FROM public.esign_versions WHERE id = NEW.version_id;
  SELECT ec.org_id, ec.lease_id INTO STRICT v_org, v_lease FROM public.esign_cases ec WHERE ec.id = v.case_id;
  IF (v.state->>'v3') IS DISTINCT FROM 'true' THEN
    IF NEW.email IS NULL THEN RAISE EXCEPTION 'Signer email required' USING ERRCODE = '23514'; END IF;
    IF NEW.identity_method IS NOT NULL THEN RAISE EXCEPTION 'Signer state mismatch' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END IF;
  IF v.sign_by IS NULL OR v.sign_by <= clock_timestamp() THEN RAISE EXCEPTION 'Signing expired' USING ERRCODE = '23514'; END IF;
  SELECT lower(u.email::text) INTO v_login FROM auth.users u WHERE u.id = NEW.id
   AND u.email IS NOT NULL AND lower(u.email::text) !~ '^portal-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@demo\.condola\.local$';

  IF TG_OP = 'INSERT' THEN
    IF NEW.party_role = 'company' THEN
      IF v.signing_pair <> 'company_tenant' OR v.status <> 'draft'
        OR NOT app.b001s3a_company_signer_ok(v_org, NEW.id)
        OR jsonb_typeof(NEW.state->'represents') IS DISTINCT FROM 'object'
        OR (NEW.state->'represents'->>'orgId') IS DISTINCT FROM v_org::text
        OR (NEW.state ? 'contactId')
        OR (NEW.email IS NOT NULL AND NEW.email IS DISTINCT FROM v_login) THEN
        RAISE EXCEPTION 'Signer not eligible' USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.party_role IN ('owner','tenant') THEN
      IF (NEW.party_role = 'owner' AND v.signing_pair <> 'owner_tenant')
        OR app.b001s3a_staff_member(v_org, NEW.id)
        OR (NEW.state->>'contactId') IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM app.b001s3a_current_tenants(v_lease) t JOIN public.contacts c ON c.id = t.contact_id
           WHERE NEW.party_role = 'tenant' AND t.user_id = NEW.id AND t.contact_id::text = NEW.state->>'contactId'
             AND (NEW.email IS NULL OR NEW.email = lower(c.email::text) OR NEW.email = v_login)
          UNION ALL
          SELECT 1 FROM app.b001s3a_current_owners(v_lease) w JOIN public.contacts c ON c.id = w.contact_id
           WHERE NEW.party_role = 'owner' AND w.user_id = NEW.id AND w.contact_id::text = NEW.state->>'contactId'
             AND (NEW.email IS NULL OR NEW.email = lower(c.email::text) OR NEW.email = v_login)) THEN
        RAISE EXCEPTION 'Signer not eligible' USING ERRCODE = '42501';
      END IF;
      -- After the send, a row may be added only by the bind: it must carry the pending entry's attributes.
      IF v.status <> 'draft' AND NOT (coalesce(v.state->'pendingSigners','[]'::jsonb) @> jsonb_build_array(jsonb_build_object(
           'contactId', NEW.state->>'contactId', 'role', NEW.party_role,
           'documentCheckRequired', coalesce(NEW.state->'documentCheckRequired', 'null'::jsonb)))) THEN
        RAISE EXCEPTION 'Signers can only be added to drafts' USING ERRCODE = '23514';
      END IF;
    ELSE
      RAISE EXCEPTION 'Signer not eligible' USING ERRCODE = '42501';
    END IF;
    IF jsonb_typeof(NEW.state->'documentCheckRequired') IS DISTINCT FROM 'boolean' THEN
      RAISE EXCEPTION 'Signer state mismatch' USING ERRCODE = '23514';
    END IF;
    -- identityMethods equal the facts: email iff an email is stored, line iff a linked LINE identity (S3A-R04).
    v_want := (SELECT coalesce(jsonb_agg(m ORDER BY m), '[]'::jsonb) FROM unnest(ARRAY[
      CASE WHEN NEW.email IS NOT NULL THEN 'email' END,
      CASE WHEN app.b001s3a_line_linked(v_org, NEW.id) THEN 'line' END]) AS m WHERE m IS NOT NULL);
    v_methods := CASE WHEN jsonb_typeof(NEW.state->'identityMethods') = 'array' THEN NEW.state->'identityMethods' END;
    IF jsonb_array_length(v_want) = 0 OR v_methods IS DISTINCT FROM v_want THEN
      RAISE EXCEPTION 'Signer not eligible' USING ERRCODE = '42501';
    END IF;
    -- Code r1 BLOCKING 3: a 3.0 signer row starts with no identity step and no signature.
    IF NEW.identity_method IS NOT NULL OR NEW.email_step_state IS DISTINCT FROM 'pending'
      OR NEW.email_step_at IS NOT NULL OR NEW.signed_at IS NOT NULL
      OR (NEW.state->>'status') IS DISTINCT FROM 'pending_consent' THEN
      RAISE EXCEPTION 'Signer state mismatch' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: protected attributes are frozen; the identity method is recorded once, from the frozen set, and
  -- re-checked against current facts when the identity step completes.
  IF (NEW.state->'documentCheckRequired') IS DISTINCT FROM (OLD.state->'documentCheckRequired')
    OR (NEW.state->'identityMethods') IS DISTINCT FROM (OLD.state->'identityMethods')
    OR (NEW.state->'contactId') IS DISTINCT FROM (OLD.state->'contactId')
    OR (NEW.state->'represents') IS DISTINCT FROM (OLD.state->'represents')
    OR (OLD.identity_method IS NOT NULL AND NEW.identity_method IS DISTINCT FROM OLD.identity_method) THEN
    RAISE EXCEPTION 'Signer identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.identity_method IS NOT NULL AND (
       NOT (coalesce(OLD.state->'identityMethods','[]'::jsonb) ? NEW.identity_method)
    OR (NEW.state->'identity'->>'method') IS DISTINCT FROM NEW.identity_method
    OR (NEW.identity_method = 'email' AND NEW.email IS NULL)) THEN
    RAISE EXCEPTION 'Signer state mismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW.email_step_state = 'completed' AND NEW.identity_method IS NULL THEN
    RAISE EXCEPTION 'Signer state mismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW.email_step_state = 'completed' AND OLD.email_step_state IS DISTINCT FROM 'completed'
    AND NEW.identity_method = 'line' AND NOT app.b001s3a_line_linked(v_org, NEW.id) THEN
    RAISE EXCEPTION 'Signer state mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- Deferred: a signer row on a 3.0 version is listed in the version state by commit, and its contact is no
-- longer pending (the bind wrote both halves).
CREATE FUNCTION app.b001s3a_esign_v3_bound() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v public.esign_versions; v_org uuid;
BEGIN
  SELECT * INTO v FROM public.esign_versions WHERE id = NEW.version_id;
  IF NOT FOUND OR (v.state->>'v3') IS DISTINCT FROM 'true' THEN RETURN NULL; END IF;
  SELECT ec.org_id INTO STRICT v_org FROM public.esign_cases ec WHERE ec.id = v.case_id;
  IF NOT (coalesce(v.state->'signers','[]'::jsonb) @> jsonb_build_array(jsonb_build_object('id', NEW.id::text, 'role', NEW.party_role)))
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(v.state->'pendingSigners','[]'::jsonb)) p
                JOIN public.contacts c ON c.org_id = v_org AND c.id::text = p->>'contactId'
               WHERE c.user_id = NEW.id AND p->>'role' = NEW.party_role) THEN
    RAISE EXCEPTION 'Signer not recorded in the signing' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- esign_signature_images: 3.0 signing-time binds. Fires after esign_image_guard (name order).
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.b001s3a_esign_v3_image() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v public.esign_versions; v_org uuid; v_role text;
BEGIN
  SELECT * INTO STRICT v FROM public.esign_versions WHERE id = NEW.version_id;
  IF (v.state->>'v3') IS DISTINCT FROM 'true' THEN RETURN NEW; END IF;
  SELECT ec.org_id INTO STRICT v_org FROM public.esign_cases ec WHERE ec.id = v.case_id;
  IF v.sign_by <= clock_timestamp() THEN RAISE EXCEPTION 'Signing expired' USING ERRCODE = '23514'; END IF;
  -- Narrowing only (S1 rationale): anon and authenticated hold no INSERT on this table.
  IF auth.uid() IS NULL OR NEW.signer_id IS DISTINCT FROM auth.uid() OR NOT EXISTS (
       SELECT 1 FROM public.auth_sessions s WHERE s.user_id = NEW.signer_id AND s.revoked_at IS NULL
          AND s.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'Signer must be the session user' USING ERRCODE = '42501';
  END IF;
  SELECT s.party_role INTO STRICT v_role FROM public.esign_signers s WHERE s.version_id = NEW.version_id AND s.id = NEW.signer_id;
  IF v_role = 'company' AND NOT app.b001s3a_company_signer_ok(v_org, NEW.signer_id) THEN
    RAISE EXCEPTION 'Signer not eligible' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;


-- B001-S3a: one marked edit each to the two shared e-sign guards (from their live bodies; md5 asserted above).
CREATE OR REPLACE FUNCTION public.esign_version_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  keep_until timestamptz;
  predecessor public.esign_versions;
  marker text;
BEGIN
  SELECT retention_until INTO STRICT keep_until
    FROM public.esign_cases WHERE id = NEW.case_id FOR UPDATE;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' OR NEW.final_digest IS NOT NULL
      OR NEW.completed_at IS NOT NULL OR NEW.voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'New versions start as drafts' USING ERRCODE = '23514';
    END IF;
    NEW.retention_until := keep_until;
    IF NEW.supersedes_version_id IS NOT NULL THEN
      SELECT * INTO STRICT predecessor FROM public.esign_versions
        WHERE id = NEW.supersedes_version_id AND case_id = NEW.case_id;
      IF predecessor.status <> 'fully_signed' THEN
        RAISE EXCEPTION 'Predecessor is not effective' USING ERRCODE = '23514';
      END IF;
      marker := '本版取代 ' ||
        to_char(predecessor.completed_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD') ||
        ' 簽署之前版';
      IF NEW.replacement_text IS DISTINCT FROM marker OR NOT EXISTS (
        SELECT 1 FROM regexp_split_to_table(NEW.body, E'\r?\n') AS line
          WHERE trim(line) = marker
      ) THEN
        RAISE EXCEPTION 'Replacement text required' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.replacement_text IS NOT NULL THEN
      RAISE EXCEPTION 'Replacement text requires a predecessor' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF (to_jsonb(NEW) - ARRAY[
      'status','state','final_pdf_bytes','final_digest','completed_at',
      'void_reason','voided_by','voided_at'
    ]) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY[
      'status','state','final_pdf_bytes','final_digest','completed_at',
      'void_reason','voided_by','voided_at'
    ]) THEN
      RAISE EXCEPTION 'Document content and retention are immutable' USING ERRCODE = '23514';
    END IF;

    IF OLD.status IN ('voided','superseded') THEN
      RAISE EXCEPTION 'Old version is read-only' USING ERRCODE = '23514';
    END IF;

    IF OLD.status = 'fully_signed' THEN
      IF NEW.status <> 'superseded' OR
        (to_jsonb(NEW) - ARRAY['status','state']) IS DISTINCT FROM
        (to_jsonb(OLD) - ARRAY['status','state']) OR
        (NEW.state - ARRAY['status','effect']) IS DISTINCT FROM
        (OLD.state - ARRAY['status','effect']) OR NOT EXISTS (
          SELECT 1 FROM public.esign_versions v
          WHERE v.case_id = OLD.case_id AND v.supersedes_version_id = OLD.id
            AND v.status = 'fully_signed'
        ) THEN
        RAISE EXCEPTION 'Both parties must complete the replacement first'
          USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.status = 'superseded' THEN
      RAISE EXCEPTION 'Only a fully signed version can be superseded' USING ERRCODE = '23514';
    ELSIF NEW.status <> 'voided' AND NOT (
      (OLD.status = 'draft' AND NEW.status IN ('draft','sent')) OR
      (OLD.status = 'sent' AND NEW.status IN ('sent','partially_signed','fully_signed')) OR
      (OLD.status = 'partially_signed' AND NEW.status IN ('partially_signed','fully_signed'))
    ) THEN
      RAISE EXCEPTION 'Invalid version transition' USING ERRCODE = '23514';
    END IF;

    IF NEW.status = 'voided' AND NOT EXISTS (
      SELECT 1 FROM public.esign_cases c JOIN public.org_members m ON m.org_id = c.org_id
      WHERE c.id = NEW.case_id AND m.user_id = NEW.voided_by
        AND m.role = 'admin' AND m.status = 'active' AND NOT app.b056_member_paused(m.org_id, m.user_id)
    ) THEN
      RAISE EXCEPTION 'Company admin required to void' USING ERRCODE = '42501';
    END IF;

    -- B001-S1 begin: the void actor is the acting session user (fail closed)
    IF NEW.status = 'voided' AND (
      auth.uid() IS NULL
      OR NEW.voided_by IS DISTINCT FROM auth.uid()
      OR NEW.state->>'voided_by' IS DISTINCT FROM NEW.voided_by::text
      OR NOT EXISTS (
        SELECT 1 FROM public.auth_sessions s
        WHERE s.user_id = NEW.voided_by AND s.revoked_at IS NULL
          AND s.expires_at > clock_timestamp()
      )
    ) THEN
      RAISE EXCEPTION 'Void actor must be the session user' USING ERRCODE = '42501';
    END IF;
    -- B001-S1 end

    IF NEW.status = 'fully_signed' AND OLD.status <> 'fully_signed' THEN
      IF EXISTS (
        SELECT 1 FROM public.esign_signers s
        WHERE s.version_id = NEW.id AND
          (s.signed_at IS NULL OR s.email_step_state <> 'completed' OR NOT EXISTS (
            SELECT 1 FROM public.esign_signature_images i
            WHERE i.version_id = s.version_id AND i.signer_id = s.id
              AND i.document_digest = NEW.content_digest
          ))
      ) OR ((NEW.state->>'v3') IS DISTINCT FROM 'true' AND (NOT EXISTS ( -- B001-S3a: 3.0 composition is esign_version_v3_guard's
        SELECT 1 FROM public.esign_signers WHERE version_id = NEW.id AND party_role = 'owner'
      ) OR NOT EXISTS (
        SELECT 1 FROM public.esign_signers WHERE version_id = NEW.id AND party_role = 'tenant'
      ))) THEN
        RAISE EXCEPTION 'Both parties must sign' USING ERRCODE = '23514';
      END IF;
    ELSIF OLD.status <> 'fully_signed' AND
      (NEW.final_digest IS NOT NULL OR NEW.completed_at IS NOT NULL) THEN
      RAISE EXCEPTION 'Final artifact requires both signatures' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.state->>'id' IS DISTINCT FROM NEW.id::text OR
    NEW.state->>'body' IS DISTINCT FROM NEW.body OR
    NEW.state->>'documentDigest' IS DISTINCT FROM NEW.content_digest OR
    NEW.state->>'status' IS DISTINCT FROM (CASE NEW.status
      WHEN 'fully_signed' THEN 'completed'
      WHEN 'partially_signed' THEN 'signing'
      ELSE NEW.status END) THEN
    RAISE EXCEPTION 'Domain state mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.esign_child_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v public.esign_versions;
BEGIN
  SELECT * INTO STRICT v FROM public.esign_versions WHERE id = NEW.version_id;
  PERFORM 1 FROM public.esign_cases WHERE id = v.case_id FOR UPDATE;
  SELECT * INTO STRICT v FROM public.esign_versions WHERE id = NEW.version_id;

  IF v.status IN ('fully_signed','voided','superseded') THEN
    RAISE EXCEPTION 'Old version evidence is read-only' USING ERRCODE = '23514';
  END IF;

  IF TG_TABLE_NAME = 'esign_signers' THEN
    IF TG_OP = 'INSERT' AND v.status <> 'draft'
      AND NOT app.b001s3a_bind_allowed(NEW.version_id, NEW.id, NEW.party_role) THEN -- B001-S3a: the lazy bind
      RAISE EXCEPTION 'Signers can only be added to drafts' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'UPDATE' AND (
      OLD.signed_at IS NOT NULL OR
      (NEW.version_id, NEW.id, NEW.party_role, NEW.email) IS DISTINCT FROM
      (OLD.version_id, OLD.id, OLD.party_role, OLD.email)
    ) THEN
      RAISE EXCEPTION 'Signer identity is immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.state->>'id' IS DISTINCT FROM NEW.id::text OR
      NEW.state->>'role' IS DISTINCT FROM NEW.party_role THEN
      RAISE EXCEPTION 'Signer state mismatch' USING ERRCODE = '23514';
    END IF;
    IF NEW.signed_at IS NOT NULL AND (
      NEW.email_step_state <> 'completed' OR NOT EXISTS (
        SELECT 1 FROM public.esign_signature_images i
        WHERE i.version_id = NEW.version_id AND i.signer_id = NEW.id
          AND i.signed_at = NEW.signed_at
      )
    ) THEN
      RAISE EXCEPTION 'Signature evidence required' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF NEW.document_digest <> v.content_digest OR NOT EXISTS (
      SELECT 1 FROM public.esign_signers s
      WHERE s.version_id = NEW.version_id AND s.id = NEW.signer_id
        AND s.email_step_state = 'completed'
        AND s.state->>'status' = 'pending_signature'
        AND s.state->'consent' IS NOT NULL
        AND s.state->>'reviewedAt' IS NOT NULL
        AND (NOT coalesce((s.state->>'documentCheckRequired')::boolean, false)
          OR s.state->'foreignDocumentCheck' IS NOT NULL)
    ) THEN
      RAISE EXCEPTION 'Signature prerequisites required' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

-- B001-S3a (S3A-R02): a company signer reads only as current management; the self-signer branch is tenant/owner.
CREATE OR REPLACE FUNCTION app.esign_can_read(p_case uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.esign_cases c
    WHERE c.id = p_case AND app.esign_context_matches(c.org_id)
      AND (app.has_role(c.org_id, ARRAY['admin','manager']::public.org_role[]) OR EXISTS (
        SELECT 1 FROM public.esign_versions v
        JOIN public.esign_signers s ON s.version_id = v.id
        WHERE v.case_id = c.id AND s.id = auth.uid() AND s.party_role IN ('owner','tenant')
      ))
  );
$function$;

CREATE OR REPLACE FUNCTION app.esign_can_read_version(p_version uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.esign_versions v
    JOIN public.esign_cases c ON c.id = v.case_id
    WHERE v.id = p_version AND app.esign_context_matches(c.org_id)
      AND (app.esign_is_management(c.id) OR EXISTS (
        SELECT 1 FROM public.esign_signers s
        WHERE s.version_id = v.id AND s.id = auth.uid() AND s.party_role IN ('owner','tenant')
      ))
  );
$function$;

CREATE OR REPLACE FUNCTION app.esign_audit_summary(p_case uuid)
 RETURNS TABLE(version_id uuid, signer_id uuid, signed_at timestamp with time zone, email_step_state text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT s.version_id, s.id, s.signed_at, s.email_step_state
  FROM public.esign_versions v JOIN public.esign_signers s ON s.version_id = v.id
  WHERE v.case_id = p_case AND app.esign_can_read(p_case)
    AND (app.esign_is_management(p_case) OR (s.id = auth.uid() AND s.party_role IN ('owner','tenant')));
$function$;

REVOKE ALL ON FUNCTION app.b001s3a_staff_member(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b001s3a_company_signer_ok(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b001s3a_current_tenants(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b001s3a_current_owners(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b001s3a_line_linked(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b001s3a_signer_facts(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b001s3a_bind_allowed(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b001s3a_pending_subsequence(jsonb, jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b001s3a_esign_v3_version() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b001s3a_esign_v3_signer() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b001s3a_esign_v3_bound() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b001s3a_esign_v3_image() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.b001s3a_signer_facts(uuid, uuid), app.b001s3a_company_signer_ok(uuid, uuid) TO service_role;

CREATE TRIGGER esign_version_v3_guard BEFORE INSERT OR UPDATE ON public.esign_versions
  FOR EACH ROW EXECUTE FUNCTION app.b001s3a_esign_v3_version();
CREATE TRIGGER esign_signer_v3_guard BEFORE INSERT OR UPDATE ON public.esign_signers
  FOR EACH ROW EXECUTE FUNCTION app.b001s3a_esign_v3_signer();
-- Queued only for 3.0 signer rows (they always carry identityMethods), so legacy writes queue no deferred event.
CREATE CONSTRAINT TRIGGER esign_signer_v3_bound AFTER INSERT ON public.esign_signers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.state ? 'identityMethods')
  EXECUTE FUNCTION app.b001s3a_esign_v3_bound();
CREATE TRIGGER esign_image_v3_guard BEFORE INSERT ON public.esign_signature_images
  FOR EACH ROW EXECUTE FUNCTION app.b001s3a_esign_v3_image();

COMMIT;
