-- F01 / Ron 2026-12-19, decision 5A. Application-specific retention.
-- Add a service-only, count-first gateway; applying this migration purges nothing.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

INSERT INTO public.platform_settings(key, value, description)
VALUES ('APPLICANT_PURGE_ENABLED', '"off"'::jsonb,
  'Applicant retention. off (default), dry_run (counts only), on (explicit deletion permitted).')
ON CONFLICT (key) DO NOTHING;

-- The original plan queue records creation and a payment stamp, but no
-- subsequent correspondence timestamp. Preserve historical creation dates.
ALTER TABLE public.pricing_apply_requests ADD COLUMN last_activity_at timestamptz;

CREATE FUNCTION app.applicant_retention_plan_activity() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW IS DISTINCT FROM OLD THEN
    NEW.last_activity_at := clock_timestamp();
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_plan_activity() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER applicant_retention_plan_activity
BEFORE UPDATE ON public.pricing_apply_requests
FOR EACH ROW EXECUTE FUNCTION app.applicant_retention_plan_activity();

-- A contact is allowed to disappear only if its sole dependents are the QR
-- applications themselves. Check actual FK relationships, including cascading
-- and SET NULL FKs, so an independent business record or storage reference
-- cannot be accidentally destroyed as the schema grows. The independent unit
-- binding and vendor-link history also have contact references without FKs.
CREATE FUNCTION app.applicant_retention_contact_has_dependencies(p_contact uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  dep record;
  has_rows boolean;
BEGIN
  IF EXISTS (SELECT 1 FROM app.unit_bindings WHERE contact_id = p_contact)
     OR EXISTS (SELECT 1 FROM app.b026_vendor_link_events WHERE contact_id = p_contact) THEN
    RETURN true;
  END IF;

  FOR dep IN
    SELECT f.conrelid AS relation_id, ns.nspname AS schema_name, rel.relname AS table_name,
           string_agg(format('d.%I = c.%I', child.attname, parent.attname), ' AND ' ORDER BY s.i) AS match_columns
    FROM pg_constraint f
    JOIN pg_class rel ON rel.oid = f.conrelid
    JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    CROSS JOIN LATERAL generate_subscripts(f.conkey, 1) AS s(i)
    JOIN pg_attribute child ON child.attrelid = f.conrelid AND child.attnum = f.conkey[s.i]
    JOIN pg_attribute parent ON parent.attrelid = f.confrelid AND parent.attnum = f.confkey[s.i]
    WHERE f.contype = 'f' AND f.confrelid = 'public.contacts'::regclass
      AND f.conrelid <> 'app.b005_unit_qr_applicants'::regclass
    GROUP BY f.oid, f.conrelid, ns.nspname, rel.relname
  LOOP
    IF row_security_active(dep.relation_id) THEN
      RAISE EXCEPTION 'applicant purge cannot inspect contact dependencies' USING ERRCODE = '42501';
    END IF;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I d JOIN public.contacts c ON %s WHERE c.id = $1)',
                   dep.schema_name, dep.table_name, dep.match_columns)
      INTO has_rows USING p_contact;
    IF has_rows THEN RETURN true; END IF;
  END LOOP;
  RETURN false;
END;
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_contact_has_dependencies(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.purge_due_applicants(p_count_only boolean DEFAULT true)
RETURNS TABLE(qr_count bigint, plan_count bigint, qr_context_count bigint, qr_contact_count bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET timezone = 'UTC' AS $$
DECLARE
  v_delete boolean := p_count_only IS FALSE;
  v_mode jsonb;
  v_now timestamptz;
  v_qr_ids uuid[];
  v_plan_ids uuid[];
  v_context_ids uuid[];
  v_contact_ids uuid[];
  v_deleted bigint;
BEGIN
  IF v_delete THEN
    SELECT value INTO v_mode FROM public.platform_settings WHERE key = 'APPLICANT_PURGE_ENABLED';
    IF v_mode = '"dry_run"'::jsonb THEN
      v_delete := false;
    ELSIF v_mode IS DISTINCT FROM '"on"'::jsonb THEN
      RAISE EXCEPTION 'applicant purge is disabled' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Full visibility is necessary for a global erasure decision. A definer
  -- whose table access would be filtered by RLS must fail closed.
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY[
      'public.platform_settings'::regclass, 'public.contacts'::regclass,
      'public.lease_parties'::regclass, 'public.org_members'::regclass,
      'public.audit_log'::regclass, 'app.b005_unit_qr_applicants'::regclass,
      'app.b005_unit_qr_contexts'::regclass, 'app.b005_unit_qr_contacts'::regclass,
      'app.b005_unit_qr_forms'::regclass, 'app.b005_unit_qr_selections'::regclass,
      'public.pricing_apply_requests'::regclass, 'app.b056_org_trials'::regclass,
      'app.unit_bindings'::regclass, 'app.b026_vendor_accounts'::regclass,
      'app.b026_vendor_link_events'::regclass
    ]) AS rel(id) WHERE row_security_active(rel.id::oid)
  ) THEN
    RAISE EXCEPTION 'applicant purge requires unfiltered access' USING ERRCODE = '42501';
  END IF;

  IF v_delete THEN
    -- A real purge needs a fresh snapshot after acquiring the write fences.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'applicant purge requires read committed' USING ERRCODE = '25001';
    END IF;
    -- Follow the QR gateway's settings-first ordering; a busy writer aborts
    -- this operation immediately. Hold flag and relationship rows stable
    -- until commit, including cross-org membership and role changes.
    LOCK TABLE public.platform_settings IN SHARE MODE NOWAIT;
    SELECT value INTO v_mode FROM public.platform_settings WHERE key = 'APPLICANT_PURGE_ENABLED';
    IF v_mode IS DISTINCT FROM '"on"'::jsonb THEN
      RAISE EXCEPTION 'applicant purge is disabled' USING ERRCODE = '42501';
    END IF;

    LOCK TABLE public.contacts, public.lease_parties, public.org_members,
      app.b005_unit_qr_applicants, app.b005_unit_qr_contexts, app.b005_unit_qr_contacts,
      app.b005_unit_qr_forms, app.b005_unit_qr_selections,
      public.pricing_apply_requests, app.b056_org_trials, app.unit_bindings,
      app.b026_vendor_accounts, app.b026_vendor_link_events
      IN SHARE ROW EXCLUSIVE MODE NOWAIT;

    -- A concurrent FK insert takes a key-share lock on the contact. Fence it
    -- before the dependency scan, including references from future tables.
    PERFORM 1 FROM public.contacts c
    WHERE EXISTS (SELECT 1 FROM app.b005_unit_qr_contacts m WHERE m.contact_id = c.id)
      AND EXISTS (SELECT 1 FROM app.b005_unit_qr_applicants a WHERE a.contact_id = c.id)
    ORDER BY c.id FOR UPDATE OF c NOWAIT;
  END IF;

  v_now := clock_timestamp();

  -- Compute both sources and all dependent targets in one snapshot. The
  -- historical lease-party trail protects a former party even if its live row
  -- was removed. A QR-only (unbound) contact still resolves through its
  -- private applicant mapping, across organizations as well as within one.
  WITH lease_party_contacts AS MATERIALIZED (
    SELECT contact_id::text AS contact_id FROM public.lease_parties
    UNION
    SELECT old_row->>'contact_id' FROM public.audit_log WHERE table_name = 'lease_parties'
    UNION
    SELECT new_row->>'contact_id' FROM public.audit_log WHERE table_name = 'lease_parties'
  ), protected_contacts AS MATERIALIZED (
    SELECT c.id, c.user_id
    FROM public.contacts c
    WHERE c.is_owner OR c.is_vendor
      OR EXISTS (SELECT 1 FROM lease_party_contacts h WHERE h.contact_id = c.id::text)
      OR EXISTS (SELECT 1 FROM app.unit_bindings b WHERE b.org_id = c.org_id AND b.contact_id = c.id AND b.lease_id IS NOT NULL)
  ), protected_users AS MATERIALIZED (
    SELECT user_id::text AS user_id FROM public.org_members
    UNION SELECT user_id::text FROM protected_contacts WHERE user_id IS NOT NULL
    UNION SELECT a.user_id::text FROM app.b005_unit_qr_applicants a JOIN protected_contacts c ON c.id = a.contact_id
    UNION SELECT user_id::text FROM app.b026_vendor_accounts
    UNION SELECT user_id::text FROM app.unit_bindings WHERE lease_id IS NOT NULL OR status = 'lease_linked'
    -- Former contact-to-account bindings may survive only in the audit trail.
    -- Keep the comparison as text so unrelated legacy audit payloads cannot
    -- produce a UUID cast error.
    UNION SELECT a.old_row->>'user_id' FROM public.audit_log a
      JOIN lease_party_contacts p ON p.contact_id = a.row_id WHERE a.table_name = 'contacts'
    UNION SELECT a.new_row->>'user_id' FROM public.audit_log a
      JOIN lease_party_contacts p ON p.contact_id = a.row_id WHERE a.table_name = 'contacts'
  ), qr_due AS MATERIALIZED (
    SELECT a.id, a.contact_id, a.org_id, a.unit_id, a.user_id
    FROM app.b005_unit_qr_applicants a
    WHERE a.created_at <= v_now - interval '90 days'
      AND NOT EXISTS (SELECT 1 FROM protected_users p WHERE p.user_id = a.user_id::text)
      AND NOT EXISTS (
        SELECT 1 FROM app.b005_unit_qr_contexts x
        WHERE x.org_id = a.org_id AND x.unit_id = a.unit_id AND x.user_id = a.user_id
          AND greatest(x.created_at, x.scanned_at, x.completed_at) > v_now - interval '90 days'
      )
  ), qr_eligible AS MATERIALIZED (
    SELECT d.* FROM qr_due d
    JOIN public.contacts c ON c.org_id = d.org_id AND c.id = d.contact_id
    LEFT JOIN app.b005_unit_qr_contacts marker ON marker.contact_id = c.id
    WHERE CASE WHEN marker.contact_id IS NULL THEN true ELSE
      -- These fields are absent when B-005 creates the contact. Preserve
      -- later independent data, including fields the B-005 audit does not mask.
      num_nonnulls(c.legal_name, c.company_name, c.notes, c.vendor_trade,
                  c.line_user_id, c.id_number_hash, c.receipt_title) = 0
      AND cardinality(c.bank_account_last5) = 0
      AND NOT app.applicant_retention_contact_has_dependencies(c.id)
    END
  ), plan_eligible AS MATERIALIZED (
    SELECT p.id FROM public.pricing_apply_requests p
    WHERE greatest(p.created_at, p.paid_received_set_at, p.last_activity_at) <= v_now - interval '1 year'
      AND p.status <> 'activated' AND p.paid_received_on IS NULL
      AND NOT EXISTS (SELECT 1 FROM app.b056_org_trials t WHERE t.paid_apply_request_id = p.id)
      AND NOT EXISTS (SELECT 1 FROM protected_users u WHERE u.user_id = p.user_id::text)
  ), context_eligible AS (
    SELECT x.id FROM app.b005_unit_qr_contexts x
    WHERE x.user_id IS NOT NULL
      AND greatest(x.created_at, x.scanned_at, x.completed_at) <= v_now - interval '90 days'
      AND NOT EXISTS (SELECT 1 FROM protected_users p WHERE p.user_id = x.user_id::text)
      AND (EXISTS (SELECT 1 FROM qr_eligible q WHERE q.org_id = x.org_id AND q.unit_id = x.unit_id AND q.user_id = x.user_id)
        OR NOT EXISTS (SELECT 1 FROM app.b005_unit_qr_applicants a WHERE a.org_id = x.org_id AND a.unit_id = x.unit_id AND a.user_id = x.user_id))
  ), contact_eligible AS (
    SELECT m.contact_id FROM app.b005_unit_qr_contacts m
    WHERE EXISTS (SELECT 1 FROM qr_eligible q WHERE q.contact_id = m.contact_id)
      AND NOT EXISTS (
        SELECT 1 FROM app.b005_unit_qr_applicants a WHERE a.contact_id = m.contact_id
          AND NOT EXISTS (SELECT 1 FROM qr_eligible q WHERE q.id = a.id)
      )
  )
  SELECT ARRAY(SELECT id FROM qr_eligible), ARRAY(SELECT id FROM plan_eligible),
         ARRAY(SELECT id FROM context_eligible), ARRAY(SELECT contact_id FROM contact_eligible)
  INTO v_qr_ids, v_plan_ids, v_context_ids, v_contact_ids;

  qr_count := cardinality(v_qr_ids);
  plan_count := cardinality(v_plan_ids);
  qr_context_count := cardinality(v_context_ids);
  qr_contact_count := cardinality(v_contact_ids);

  IF v_delete THEN
    -- Context FK cascades are limited to the QR form and selection records.
    DELETE FROM app.b005_unit_qr_contexts WHERE id = ANY(v_context_ids);
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    IF v_deleted <> qr_context_count THEN RAISE EXCEPTION 'applicant purge context count changed'; END IF;
    DELETE FROM app.b005_unit_qr_applicants WHERE id = ANY(v_qr_ids);
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    IF v_deleted <> qr_count THEN RAISE EXCEPTION 'applicant purge QR count changed'; END IF;
    DELETE FROM public.pricing_apply_requests WHERE id = ANY(v_plan_ids);
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    IF v_deleted <> plan_count THEN RAISE EXCEPTION 'applicant purge plan count changed'; END IF;
    -- Keep the QR provenance tombstone so the existing DELETE audit stays
    -- masked. All applicant rows were explicitly deleted before the contact.
    DELETE FROM public.contacts WHERE id = ANY(v_contact_ids);
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    IF v_deleted <> qr_contact_count THEN RAISE EXCEPTION 'applicant purge contact count changed'; END IF;
  END IF;

  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.purge_due_applicants(boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.purge_due_applicants(boolean) TO service_role;

COMMIT;
