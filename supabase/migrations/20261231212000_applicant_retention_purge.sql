-- F01 / Ron 2026-12-19, decision 5A and CoS rulings 4-6.
-- Count-first, service-only maintenance; applying this migration purges nothing.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

INSERT INTO public.platform_settings(key, value, description)
VALUES ('APPLICANT_PURGE_ENABLED', '"off"'::jsonb,
  'Applicant retention. off (default), dry_run (counts only), on (explicit deletion permitted).')
ON CONFLICT (key) DO NOTHING;

-- F01 / decision 5A: the signed MOU instruction is an org setting, absent = OFF.
-- Protect the key from ordinary settings writes, including service-role writes.
CREATE FUNCTION app.set_qr_applicant_retention(p_org uuid, p_session uuid, p_enabled boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_previous jsonb;
BEGIN
  PERFORM app.b011_scope(p_org, p_org, 'live');
  IF v_actor IS NULL OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  -- Settings and org first, consistent with QR admission and B-017 governance.
  LOCK TABLE public.platform_settings IN SHARE MODE;
  SELECT settings->'qr_applicant_retention_enabled' INTO v_previous
  FROM public.organizations WHERE id = p_org FOR UPDATE;
  PERFORM 1 FROM public.org_members WHERE org_id = p_org AND user_id = v_actor FOR SHARE;
  PERFORM 1 FROM public.auth_sessions WHERE id = p_session AND user_id = v_actor FOR SHARE;
  PERFORM 1 FROM app.b056_org_trials WHERE org_id = p_org FOR SHARE;
  PERFORM public.b017_authorize(p_org, v_actor, p_session, 'settings.edit', false);
  IF app.b011_recheck(p_org, p_session, v_actor) IS DISTINCT FROM 'admin'
    OR NOT coalesce('settings.edit' = ANY(app.b017_effective(p_org, v_actor)), false)
  THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  IF v_previous IS DISTINCT FROM to_jsonb(p_enabled) THEN
    PERFORM set_config('app.qr_applicant_retention_instruction',
      jsonb_build_object('org_id', p_org, 'enabled', p_enabled)::text, true);
    UPDATE public.organizations
    SET settings = jsonb_set(settings, '{qr_applicant_retention_enabled}', to_jsonb(p_enabled), true)
    WHERE id = p_org AND jsonb_typeof(settings) = 'object';
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid organization settings' USING ERRCODE = '22023'; END IF;
    PERFORM set_config('app.qr_applicant_retention_instruction', '', true);
    INSERT INTO public.audit_log(org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, old_row, new_row)
    VALUES (p_org, v_actor, 'admin', 'organizations', p_org::text, 'update', 'qr_applicant_retention_instruction_changed',
      jsonb_build_object('qr_applicant_retention_enabled', coalesce(v_previous, 'false'::jsonb)),
      jsonb_build_object('qr_applicant_retention_enabled', p_enabled));
    -- The locks hold membership and grant changes; recheck time-based expiry/pause.
    PERFORM app.b011_recheck(p_org, p_session, v_actor);
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION app.set_qr_applicant_retention(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.set_qr_applicant_retention(uuid, uuid, boolean) TO service_role;

-- Invoker trigger: only the exact write marked by the audited command is
-- allowed. The owner check also prevents callers from forging a custom GUC.
CREATE FUNCTION app.applicant_retention_protect_setting() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_previous jsonb;
BEGIN
  IF TG_OP = 'UPDATE' THEN v_previous := OLD.settings->'qr_applicant_retention_enabled'; END IF;
  IF NEW.settings->'qr_applicant_retention_enabled' IS DISTINCT FROM v_previous
    AND (TG_OP <> 'UPDATE'
      OR current_user <> pg_get_userbyid((SELECT proowner FROM pg_proc
        WHERE oid = 'app.set_qr_applicant_retention(uuid,uuid,boolean)'::regprocedure))
      OR current_setting('app.qr_applicant_retention_instruction', true) IS DISTINCT FROM
        jsonb_build_object('org_id', NEW.id, 'enabled', NEW.settings->'qr_applicant_retention_enabled')::text) THEN
    RAISE EXCEPTION 'applicant retention instruction requires audited admin command' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_protect_setting() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER applicant_retention_protect_setting BEFORE INSERT OR UPDATE OF settings ON public.organizations
FOR EACH ROW EXECUTE FUNCTION app.applicant_retention_protect_setting();

-- Add nullable first to preserve legacy NULLs, then default new submissions to
-- their actual submission time. Record later real correspondence explicitly.
-- Existing QR scan/completion timestamps also represent applicant activity.
ALTER TABLE public.pricing_apply_requests ADD COLUMN last_correspondence_at timestamptz;
ALTER TABLE public.pricing_apply_requests ALTER COLUMN last_correspondence_at SET DEFAULT now();
ALTER TABLE app.b005_unit_qr_applicants ADD COLUMN last_correspondence_at timestamptz;
ALTER TABLE app.b005_unit_qr_applicants ALTER COLUMN last_correspondence_at SET DEFAULT now();
COMMENT ON COLUMN public.pricing_apply_requests.last_correspondence_at IS
  'Latest actual applicant submission or correspondence; NULL means legacy fallback.';
COMMENT ON COLUMN app.b005_unit_qr_applicants.last_correspondence_at IS
  'Latest actual applicant submission or correspondence; NULL means legacy fallback.';

-- Audit only the correspondence clock, without copying submitted PII or
-- message bodies into permanent audit evidence. The trigger also covers the
-- automatic message/status writers and no-op retries do not add audit rows.
CREATE FUNCTION app.applicant_retention_audit_correspondence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.audit_log(org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, old_row, new_row, changed_cols)
  VALUES (NEW.org_id, auth.uid(), coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), current_user::text),
    TG_TABLE_NAME, NEW.id::text, 'update', 'applicant_correspondence_recorded',
    jsonb_build_object('last_correspondence_at', OLD.last_correspondence_at),
    jsonb_build_object('last_correspondence_at', NEW.last_correspondence_at), ARRAY['last_correspondence_at']);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_audit_correspondence() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER applicant_retention_audit_qr_correspondence AFTER UPDATE ON app.b005_unit_qr_applicants
FOR EACH ROW WHEN (OLD.last_correspondence_at IS DISTINCT FROM NEW.last_correspondence_at)
EXECUTE FUNCTION app.applicant_retention_audit_correspondence();
CREATE TRIGGER applicant_retention_audit_plan_correspondence AFTER UPDATE ON public.pricing_apply_requests
FOR EACH ROW WHEN (OLD.last_correspondence_at IS DISTINCT FROM NEW.last_correspondence_at)
EXECUTE FUNCTION app.applicant_retention_audit_correspondence();

-- Trusted service maintenance records an actual exchange against exactly one
-- applicant in the pinned live organization. The unscoped platform queue is
-- distinct: NULL org is allowed only for an org-less website plan request.
CREATE FUNCTION app.applicant_record_correspondence(
  p_org uuid, p_source text, p_application uuid, p_corresponded_at timestamptz
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE
  v_created timestamptz;
  v_previous timestamptz;
BEGIN
  IF p_source IS NULL OR p_source NOT IN ('qr', 'plan') OR p_application IS NULL
    OR p_corresponded_at IS NULL OR NOT isfinite(p_corresponded_at)
    OR p_corresponded_at > clock_timestamp()
  THEN
    RAISE EXCEPTION 'invalid applicant correspondence' USING ERRCODE = '22023';
  END IF;

  IF p_org IS NULL THEN
    IF p_source <> 'plan' OR nullif(current_setting('app.active_org_id', true), '') IS NOT NULL
      OR coalesce(nullif(current_setting('app.env', true), ''), 'live') <> 'live'
    THEN
      RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
    END IF;
  ELSE
    PERFORM app.b011_scope(p_org, p_org, 'live');
  END IF;

  IF p_source = 'qr' THEN
    SELECT a.created_at, a.last_correspondence_at INTO v_created, v_previous
    FROM app.b005_unit_qr_applicants a WHERE a.org_id = p_org AND a.id = p_application FOR UPDATE;
  ELSE
    SELECT p.created_at, p.last_correspondence_at INTO v_created, v_previous
    FROM public.pricing_apply_requests p
    WHERE p.org_id IS NOT DISTINCT FROM p_org AND p.id = p_application FOR UPDATE;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  IF p_corresponded_at < v_created THEN
    RAISE EXCEPTION 'invalid applicant correspondence' USING ERRCODE = '22023';
  END IF;
  IF v_previous IS NOT NULL AND p_corresponded_at <= v_previous THEN RETURN; END IF;

  -- The table's clock-change trigger writes the audit in the same transaction.
  IF p_source = 'qr' THEN
    UPDATE app.b005_unit_qr_applicants SET last_correspondence_at = p_corresponded_at
    WHERE org_id = p_org AND id = p_application;
  ELSE
    UPDATE public.pricing_apply_requests SET last_correspondence_at = p_corresponded_at
    WHERE org_id IS NOT DISTINCT FROM p_org AND id = p_application;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION app.applicant_record_correspondence(uuid, text, uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.applicant_record_correspondence(uuid, text, uuid, timestamptz) TO service_role;

-- The existing plan queue's contacted state records an actual exchange.
-- A transition can supply its historical correspondence time explicitly; an
-- ordinary transition uses the time of contact. Other edits do not advance it.
CREATE FUNCTION app.applicant_retention_plan_contacted() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_at timestamptz := clock_timestamp();
BEGIN
  IF NEW.last_correspondence_at IS DISTINCT FROM OLD.last_correspondence_at
    AND NEW.last_correspondence_at IS NOT NULL THEN
    v_at := NEW.last_correspondence_at;
  END IF;
  IF NOT isfinite(v_at) OR v_at < NEW.created_at OR v_at > clock_timestamp() THEN
    RAISE EXCEPTION 'invalid applicant correspondence' USING ERRCODE = '22023';
  END IF;
  NEW.last_correspondence_at := greatest(OLD.last_correspondence_at, v_at);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_plan_contacted() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER applicant_retention_plan_contacted BEFORE UPDATE OF status ON public.pricing_apply_requests
FOR EACH ROW WHEN (NEW.status = 'contacted' AND OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION app.applicant_retention_plan_contacted();

-- Existing lease threads carry the unit relationship. Require the actual
-- applicant sender and active contact participation in that exact org/thread;
-- a general property announcement, staff/system message, or edit is not an
-- application exchange. Never advance a different unit's or org's application.
CREATE FUNCTION app.applicant_retention_message_correspondence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_at timestamptz := least(NEW.created_at, clock_timestamp());
BEGIN
  UPDATE app.b005_unit_qr_applicants a SET last_correspondence_at = v_at
  FROM public.message_threads t
  JOIN public.leases l ON l.org_id = t.org_id AND l.id = t.lease_id
  WHERE t.org_id = NEW.org_id AND t.id = NEW.thread_id AND t.kind = 'lease'
    AND a.org_id = t.org_id AND a.unit_id = l.unit_id
    AND a.contact_id = NEW.sender_contact_id AND a.user_id = NEW.sender_user_id
    AND (auth.uid() IS NULL OR auth.uid() = NEW.sender_user_id)
    AND EXISTS (SELECT 1 FROM public.thread_participants tp
      WHERE tp.org_id = t.org_id AND tp.thread_id = t.id AND tp.contact_id = a.contact_id AND tp.left_at IS NULL)
    AND v_at >= a.created_at AND (a.last_correspondence_at IS NULL OR v_at > a.last_correspondence_at);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_message_correspondence() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER applicant_retention_message_correspondence AFTER INSERT ON public.messages
FOR EACH ROW WHEN (NEW.sender_contact_id IS NOT NULL AND NEW.sender_user_id IS NOT NULL
  AND NEW.sender_member_id IS NULL AND NEW.deleted_at IS NULL)
EXECUTE FUNCTION app.applicant_retention_message_correspondence();

-- Ordered candidate discovery and targeted relationship/audit lookups. In
-- particular, do not materialize every historical lease party or protected user.
CREATE INDEX applicant_retention_qr_created_idx ON app.b005_unit_qr_applicants(created_at, id);
CREATE INDEX applicant_retention_context_created_idx ON app.b005_unit_qr_contexts(created_at, id);
CREATE INDEX applicant_retention_context_identity_idx ON app.b005_unit_qr_contexts(org_id, unit_id, user_id);
CREATE INDEX applicant_retention_qr_user_idx ON app.b005_unit_qr_applicants(user_id);
CREATE INDEX applicant_retention_qr_contact_idx ON app.b005_unit_qr_applicants(contact_id);
CREATE INDEX applicant_retention_form_context_idx ON app.b005_unit_qr_forms(context_id);
CREATE INDEX applicant_retention_selection_context_idx ON app.b005_unit_qr_selections(context_id);
-- Paid/activated plans are permanently retained; exclude them from the
-- ordered discovery index, and filter paid trial references before LIMIT.
CREATE INDEX applicant_retention_plan_created_idx ON public.pricing_apply_requests(created_at, id)
  WHERE status <> 'activated' AND paid_received_on IS NULL;
CREATE INDEX applicant_retention_trial_request_idx ON app.b056_org_trials(paid_apply_request_id)
  WHERE paid_apply_request_id IS NOT NULL;
CREATE INDEX applicant_retention_vendor_user_idx ON app.b026_vendor_accounts(user_id);
CREATE INDEX applicant_retention_vendor_history_idx ON app.b026_vendor_link_events(contact_id);
CREATE INDEX applicant_retention_binding_user_idx ON app.unit_bindings(user_id);
CREATE INDEX applicant_retention_binding_contact_idx ON app.unit_bindings(contact_id);
CREATE INDEX applicant_retention_live_party_text_idx ON public.lease_parties((contact_id::text));
CREATE INDEX applicant_retention_audit_old_party_idx ON public.audit_log((old_row->>'contact_id'))
  WHERE table_name = 'lease_parties';
CREATE INDEX applicant_retention_audit_new_party_idx ON public.audit_log((new_row->>'contact_id'))
  WHERE table_name = 'lease_parties';
CREATE INDEX applicant_retention_audit_old_user_idx ON public.audit_log((old_row->>'user_id'))
  WHERE table_name = 'contacts';
CREATE INDEX applicant_retention_audit_new_user_idx ON public.audit_log((new_row->>'user_id'))
  WHERE table_name = 'contacts';
CREATE INDEX applicant_retention_audit_contact_creator_idx ON public.audit_log(actor_user_id)
  WHERE table_name = 'contacts' AND action = 'insert';
CREATE INDEX applicant_retention_payment_payer_idx ON public.payments(org_id, payer_contact_id);
CREATE INDEX applicant_retention_repair_reporter_idx ON public.maintenance_tickets(org_id, reported_by_contact_id);
CREATE INDEX applicant_retention_repair_vendor_idx ON public.maintenance_tickets(org_id, assigned_vendor_contact_id);
CREATE INDEX applicant_retention_repair_job_contact_idx ON public.repair_vendor_jobs(vendor_contact_id, org_id);
CREATE INDEX applicant_retention_invoice_contact_idx ON public.invoices(org_id, bill_to_contact_id);
CREATE INDEX applicant_retention_signature_contact_idx ON public.lease_signatures(org_id, contact_id);
CREATE INDEX applicant_retention_expense_contact_idx ON public.expenses(org_id, vendor_contact_id);
CREATE INDEX applicant_retention_bank_owner_idx ON public.bank_accounts(org_id, owner_contact_id);
CREATE INDEX applicant_retention_meter_reader_idx ON public.meter_readings(org_id, submitted_by_contact_id);
CREATE INDEX applicant_retention_payment_event_idx ON app.b017_occurrences(org_id, payer_contact_id);
CREATE INDEX applicant_retention_invitation_contact_idx ON public.invitations(org_id, contact_id)
  WHERE status = 'pending';
CREATE INDEX applicant_retention_participant_contact_idx ON public.thread_participants(org_id, contact_id);
CREATE INDEX applicant_retention_message_contact_idx ON public.messages(org_id, sender_contact_id);

-- Organization-specific instructions are required for both previews and
-- deletion, including anonymous QR metadata. No global standing assumption.
CREATE FUNCTION app.applicant_retention_qr_authorized(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.organizations o
    WHERE o.id = p_org AND o.environment = 'live'
      AND o.settings->'qr_applicant_retention_enabled' = 'true'::jsonb
  );
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_qr_authorized(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Audit payloads are compared as text, including legacy values that may not
-- cast to UUID. Indexed lookups cover both current and historical lease parties.
CREATE FUNCTION app.applicant_retention_lease_contact(p_contact text) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.lease_parties p WHERE p.contact_id::text = p_contact)
    OR EXISTS (SELECT 1 FROM public.audit_log l WHERE l.table_name = 'lease_parties' AND l.old_row->>'contact_id' = p_contact)
    OR EXISTS (SELECT 1 FROM public.audit_log l WHERE l.table_name = 'lease_parties' AND l.new_row->>'contact_id' = p_contact);
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_lease_contact(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app.applicant_retention_protected_contact(p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.contacts c
    WHERE c.id = p_contact AND (
      c.is_owner OR c.is_vendor
      OR app.applicant_retention_lease_contact(c.id::text)
      OR EXISTS (SELECT 1 FROM app.unit_bindings b WHERE b.org_id = c.org_id AND b.contact_id = c.id
        AND (b.lease_id IS NOT NULL OR b.status = 'lease_linked'))
      OR EXISTS (SELECT 1 FROM app.b026_vendor_accounts v WHERE v.org_id = c.org_id AND v.contact_id = c.id)
    )
  );
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_protected_contact(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Independently used business contacts retain their contact identity. This
-- predicate protects contact deletion/redaction, separate from applicant eligibility.
CREATE FUNCTION app.applicant_retention_converted_contact(p_org uuid, p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT app.applicant_retention_protected_contact(p_contact)
    OR EXISTS (SELECT 1 FROM public.identity_documents d WHERE d.org_id = p_org AND d.contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.lease_signatures s WHERE s.org_id = p_org AND s.contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.org_id = p_org AND p.payer_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM app.b017_occurrences e WHERE e.org_id = p_org AND e.payer_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.invoices i WHERE i.org_id = p_org AND i.bill_to_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.ledger_entries e WHERE e.org_id = p_org AND e.contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id = p_org AND t.reported_by_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.maintenance_tickets t WHERE t.org_id = p_org AND t.assigned_vendor_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.repair_vendor_jobs j WHERE j.org_id = p_org AND j.vendor_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM app.b026_vendor_link_events v WHERE v.org_id = p_org AND v.contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.expenses e WHERE e.org_id = p_org AND e.vendor_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.property_owners o WHERE o.org_id = p_org AND o.owner_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.management_agreements m WHERE m.org_id = p_org AND m.owner_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.owner_statements s WHERE s.org_id = p_org AND s.owner_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.bank_accounts b WHERE b.org_id = p_org AND b.owner_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.meter_readings m WHERE m.org_id = p_org AND m.submitted_by_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.invitations i WHERE i.org_id = p_org AND i.contact_id = p_contact AND i.status = 'pending')
    OR EXISTS (SELECT 1 FROM app.unit_bindings b WHERE b.org_id = p_org AND b.contact_id = p_contact AND b.status = 'pending')
    OR EXISTS (SELECT 1 FROM public.thread_participants t WHERE t.org_id = p_org AND t.contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.messages m WHERE m.org_id = p_org AND m.sender_contact_id = p_contact)
    OR EXISTS (SELECT 1 FROM public.contact_channels ch WHERE ch.org_id = p_org AND ch.contact_id = p_contact);
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_converted_contact(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- A real role or lease history protects the contact identity across
-- organizations, including private QR mappings and historical contact-to-
-- account bindings. It does not protect expired application data.
CREATE FUNCTION app.applicant_retention_protected_user(p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_user IS NOT NULL AND (
    EXISTS (SELECT 1 FROM public.org_members m WHERE m.user_id = p_user)
    OR EXISTS (SELECT 1 FROM app.b026_vendor_accounts v WHERE v.user_id = p_user)
    OR EXISTS (SELECT 1 FROM app.unit_bindings b WHERE b.user_id = p_user
      AND (b.lease_id IS NOT NULL OR b.status = 'lease_linked'))
    OR EXISTS (SELECT 1 FROM public.contacts c WHERE c.user_id = p_user
      AND app.applicant_retention_protected_contact(c.id))
    OR EXISTS (SELECT 1 FROM app.b005_unit_qr_applicants a WHERE a.user_id = p_user
      AND app.applicant_retention_protected_contact(a.contact_id))
    OR EXISTS (SELECT 1 FROM public.audit_log a WHERE a.table_name = 'contacts'
      AND (a.old_row->>'user_id' = p_user::text OR a.new_row->>'user_id' = p_user::text)
      AND app.applicant_retention_lease_contact(a.row_id))
    -- The B-005 completion gateway creates generated contacts as the applicant
    -- actor. Its existing audit survives application/mapping deletion, so a
    -- later batch can still recognize a business user without retaining new PII.
    OR EXISTS (SELECT 1 FROM public.audit_log a
      JOIN app.b005_unit_qr_contacts m ON m.contact_id::text = a.row_id
      WHERE a.table_name = 'contacts' AND a.action = 'insert' AND a.actor_user_id = p_user
      AND (app.applicant_retention_protected_contact(m.contact_id) OR app.applicant_retention_lease_contact(a.row_id)))
  );
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_protected_user(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Check the actual FK catalog, including cascading and SET NULL references.
-- Perform one targeted query per FK for a bounded set of potential deletions.
-- Unit bindings, vendor-link history and dispatch jobs also reference
-- contacts without FKs.
CREATE FUNCTION app.applicant_retention_contact_dependencies(p_contacts uuid[]) RETURNS SETOF uuid
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  dep record;
  v_remaining uuid[] := p_contacts;
  v_found uuid[];
BEGIN
  IF coalesce(cardinality(v_remaining), 0) = 0 THEN RETURN; END IF;
  IF cardinality(v_remaining) > 100 THEN
    RAISE EXCEPTION 'applicant retention contact dependency batch too large' USING ERRCODE = '22023';
  END IF;

  SELECT ARRAY(
    SELECT c.id FROM unnest(v_remaining) AS c(id)
    WHERE EXISTS (SELECT 1 FROM app.unit_bindings b WHERE b.contact_id = c.id)
      OR EXISTS (SELECT 1 FROM app.b026_vendor_link_events v WHERE v.contact_id = c.id)
      OR EXISTS (SELECT 1 FROM public.repair_vendor_jobs j WHERE j.vendor_contact_id = c.id)
  ) INTO v_found;
  RETURN QUERY SELECT unnest(v_found);
  SELECT ARRAY(SELECT c.id FROM unnest(v_remaining) AS c(id) WHERE c.id <> ALL(v_found)) INTO v_remaining;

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
    EXIT WHEN cardinality(v_remaining) = 0;
    IF row_security_active(dep.relation_id) THEN
      RAISE EXCEPTION 'applicant purge cannot inspect contact dependencies' USING ERRCODE = '42501';
    END IF;
    EXECUTE format(
      'SELECT ARRAY(SELECT c.id FROM public.contacts c WHERE c.id = ANY($1)
        AND EXISTS (SELECT 1 FROM %I.%I d WHERE %s))',
      dep.schema_name, dep.table_name, dep.match_columns
    ) INTO v_found USING v_remaining;
    RETURN QUERY SELECT unnest(v_found);
    SELECT ARRAY(SELECT c.id FROM unnest(v_remaining) AS c(id) WHERE c.id <> ALL(v_found)) INTO v_remaining;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_contact_dependencies(uuid[]) FROM PUBLIC, anon, authenticated, service_role;

-- One eligibility snapshot for both modes. NULL limit means a full preview,
-- which aggregates counts without constructing unbounded ID arrays. A capped call first
-- discovers candidates, then passes those exact ID arrays to recheck under the
-- write fences. No dynamic contact-dependency scans during discovery.
CREATE FUNCTION app.applicant_retention_batch(
  p_now timestamptz, p_limit integer, p_qr_ids uuid[], p_plan_ids uuid[],
  p_context_ids uuid[], p_anonymous_ids uuid[], p_inspect_contacts boolean
)
RETURNS TABLE(
  qr_ids uuid[], plan_ids uuid[], context_ids uuid[], anonymous_ids uuid[],
  contact_ids uuid[], redact_name_ids uuid[], redact_phone_ids uuid[],
  qr_count bigint, plan_count bigint, qr_context_count bigint, qr_anonymous_context_count bigint,
  qr_contact_count bigint, qr_contact_redaction_count bigint,
  qr_fallback_count bigint, plan_fallback_count bigint,
  qr_context_fallback_count bigint, qr_anonymous_context_fallback_count bigint, qr_by_org jsonb
)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp
SET plan_cache_mode = force_custom_plan AS $$
BEGIN
  RETURN QUERY
  WITH qr_eligible AS MATERIALIZED (
    SELECT a.id, a.contact_id, a.org_id, a.unit_id, a.user_id,
           a.last_correspondence_at IS NULL AS used_fallback
    FROM app.b005_unit_qr_applicants a
    CROSS JOIN LATERAL (
      SELECT max(greatest(x.created_at, x.scanned_at, x.completed_at)) AS latest_at
      FROM app.b005_unit_qr_contexts x
      WHERE x.org_id = a.org_id AND x.unit_id = a.unit_id AND x.user_id = a.user_id
    ) activity
    WHERE (p_qr_ids IS NULL OR a.id = ANY(p_qr_ids))
      AND a.created_at <= p_now - interval '90 days'
      AND greatest(a.created_at, a.last_correspondence_at, activity.latest_at) <= p_now - interval '90 days'
      AND app.applicant_retention_qr_authorized(a.org_id)
    ORDER BY a.created_at, a.id LIMIT p_limit
  ), plan_eligible AS MATERIALIZED (
    SELECT p.id, p.last_correspondence_at IS NULL AS used_fallback
    FROM public.pricing_apply_requests p
    WHERE (p_plan_ids IS NULL OR p.id = ANY(p_plan_ids))
      AND p.created_at <= p_now - interval '1 year'
      AND greatest(p.created_at, coalesce(p.last_correspondence_at, p.paid_received_set_at)) <= p_now - interval '1 year'
      AND p.status <> 'activated' AND p.paid_received_on IS NULL
      AND NOT EXISTS (SELECT 1 FROM app.b056_org_trials t WHERE t.paid_apply_request_id = p.id)
    ORDER BY p.created_at, p.id LIMIT p_limit
  ), context_eligible AS MATERIALIZED (
    SELECT x.id, x.org_id, num_nonnulls(x.scanned_at, x.completed_at) = 0 AS used_fallback
    FROM app.b005_unit_qr_contexts x
    WHERE (p_context_ids IS NULL OR x.id = ANY(p_context_ids))
      AND x.user_id IS NOT NULL
      AND x.created_at <= p_now - interval '90 days'
      AND greatest(x.created_at, x.scanned_at, x.completed_at) <= p_now - interval '90 days'
      AND app.applicant_retention_qr_authorized(x.org_id)
      AND (
        EXISTS (SELECT 1 FROM qr_eligible q WHERE q.org_id = x.org_id AND q.unit_id = x.unit_id AND q.user_id = x.user_id)
        OR NOT EXISTS (SELECT 1 FROM app.b005_unit_qr_applicants a WHERE a.org_id = x.org_id AND a.unit_id = x.unit_id AND a.user_id = x.user_id)
      )
    ORDER BY x.created_at, x.id LIMIT p_limit
  ), anonymous_eligible AS MATERIALIZED (
    SELECT x.id, x.org_id, num_nonnulls(x.scanned_at, x.completed_at) = 0 AS used_fallback
    FROM app.b005_unit_qr_contexts x
    WHERE (p_anonymous_ids IS NULL OR x.id = ANY(p_anonymous_ids))
      AND x.user_id IS NULL
      AND x.created_at <= p_now - interval '90 days'
      AND greatest(x.created_at, x.scanned_at, x.completed_at) <= p_now - interval '90 days'
      AND app.applicant_retention_qr_authorized(x.org_id)
    ORDER BY x.created_at, x.id LIMIT p_limit
  ), contact_candidates AS MATERIALIZED (
    SELECT c.*,
      (app.applicant_retention_converted_contact(c.org_id, c.id)
        OR app.applicant_retention_protected_user(q.user_id)
        OR EXISTS (SELECT 1 FROM app.unit_bindings b WHERE b.org_id = c.org_id
          AND b.user_id = q.user_id AND b.status = 'pending')) AS business_contact,
      EXISTS (SELECT 1 FROM public.audit_log a WHERE a.table_name = 'contacts' AND a.row_id = c.id::text
        AND a.action = 'update' AND 'display_name' = ANY(a.changed_cols)) AS name_edited,
      EXISTS (SELECT 1 FROM public.audit_log a WHERE a.table_name = 'contacts' AND a.row_id = c.id::text
        AND a.action = 'update' AND 'phone_e164' = ANY(a.changed_cols)) AS phone_edited
    FROM (SELECT DISTINCT q.contact_id, q.user_id FROM qr_eligible q) q
    JOIN public.contacts c ON c.id = q.contact_id
    JOIN app.b005_unit_qr_contacts m ON m.contact_id = c.id
    WHERE p_inspect_contacts
      AND NOT EXISTS (
        SELECT 1 FROM app.b005_unit_qr_applicants a WHERE a.contact_id = c.id
          AND NOT EXISTS (SELECT 1 FROM qr_eligible q WHERE q.id = a.id)
      )
  ), contact_fields AS MATERIALIZED (
    SELECT c.id, c.org_id,
      num_nonnulls(c.user_id, c.legal_name, c.company_name, c.email, c.notes, c.vendor_trade,
        c.line_user_id, c.id_number_hash, c.receipt_title, c.timezone, c.preferred_channel, c.archived_at) = 0
        AND c.is_tenant AND c.locale = 'zh-TW'
        AND cardinality(c.bank_account_last5) = 0 AND NOT c.name_edited AND NOT c.phone_edited
        AND NOT c.business_contact AS may_delete,
      -- B-005 copied name and phone into generated contacts. A historical
      -- directory edit or an account-linked contact has independent provenance.
      c.user_id IS NULL AND NOT c.name_edited AND c.display_name <> '[redacted]'
        AND NOT c.business_contact AS redact_name,
      c.user_id IS NULL AND NOT c.phone_edited AND c.phone_e164 IS NOT NULL
        AND NOT c.business_contact AS redact_phone
    FROM contact_candidates c
  ), dependency_batches AS MATERIALIZED (
    -- Even a full preview constructs only bounded dependency arrays.
    SELECT array_agg(r.id ORDER BY r.id) AS ids
    FROM (
      SELECT c.id, (row_number() OVER (ORDER BY c.id) - 1) / 100 AS batch_number
      FROM contact_fields c WHERE c.may_delete
    ) r
    GROUP BY r.batch_number
  ), blocked_contacts AS MATERIALIZED (
    SELECT d.id FROM dependency_batches b
    CROSS JOIN LATERAL app.applicant_retention_contact_dependencies(b.ids) AS d(id)
  ), contact_decisions AS MATERIALIZED (
    SELECT c.id, c.org_id,
      c.may_delete AND NOT EXISTS (SELECT 1 FROM blocked_contacts d WHERE d.id = c.id) AS can_delete,
      c.redact_name, c.redact_phone
    FROM contact_fields c
  ), org_report AS (
    SELECT o.id AS org_id, app.applicant_retention_qr_authorized(o.id) AS instructed,
      coalesce(q.n, 0) AS qr_count, coalesce(q.fallback, 0) AS qr_fallback_count,
      coalesce(x.n, 0) AS qr_context_count, coalesce(x.fallback, 0) AS qr_context_fallback_count,
      coalesce(a.n, 0) AS qr_anonymous_context_count, coalesce(a.fallback, 0) AS qr_anonymous_context_fallback_count,
      coalesce(c.deletions, 0) AS qr_contact_count, coalesce(c.redactions, 0) AS qr_contact_redaction_count
    FROM public.organizations o
    LEFT JOIN (SELECT org_id, count(*) AS n, count(*) FILTER (WHERE used_fallback) AS fallback FROM qr_eligible GROUP BY org_id) q ON q.org_id = o.id
    LEFT JOIN (SELECT org_id, count(*) AS n, count(*) FILTER (WHERE used_fallback) AS fallback FROM context_eligible GROUP BY org_id) x ON x.org_id = o.id
    LEFT JOIN (SELECT org_id, count(*) AS n, count(*) FILTER (WHERE used_fallback) AS fallback FROM anonymous_eligible GROUP BY org_id) a ON a.org_id = o.id
    LEFT JOIN (SELECT org_id, count(*) FILTER (WHERE can_delete) AS deletions,
      count(*) FILTER (WHERE NOT can_delete AND (redact_name OR redact_phone)) AS redactions
      FROM contact_decisions GROUP BY org_id) c ON c.org_id = o.id
  )
  SELECT
    CASE WHEN p_limit IS NOT NULL THEN ARRAY(SELECT q.id FROM qr_eligible q ORDER BY q.id) END,
    CASE WHEN p_limit IS NOT NULL THEN ARRAY(SELECT p.id FROM plan_eligible p ORDER BY p.id) END,
    CASE WHEN p_limit IS NOT NULL THEN ARRAY(SELECT x.id FROM context_eligible x ORDER BY x.id) END,
    CASE WHEN p_limit IS NOT NULL THEN ARRAY(SELECT x.id FROM anonymous_eligible x ORDER BY x.id) END,
    CASE WHEN p_limit IS NOT NULL THEN ARRAY(SELECT c.id FROM contact_decisions c WHERE c.can_delete ORDER BY c.id) END,
    CASE WHEN p_limit IS NOT NULL THEN ARRAY(SELECT c.id FROM contact_decisions c WHERE NOT c.can_delete AND c.redact_name ORDER BY c.id) END,
    CASE WHEN p_limit IS NOT NULL THEN ARRAY(SELECT c.id FROM contact_decisions c WHERE NOT c.can_delete AND c.redact_phone ORDER BY c.id) END,
    (SELECT count(*) FROM qr_eligible),
    (SELECT count(*) FROM plan_eligible),
    (SELECT count(*) FROM context_eligible),
    (SELECT count(*) FROM anonymous_eligible),
    (SELECT count(*) FROM contact_decisions c WHERE c.can_delete),
    (SELECT count(*) FROM contact_decisions c WHERE NOT c.can_delete AND (c.redact_name OR c.redact_phone)),
    (SELECT count(*) FROM qr_eligible q WHERE q.used_fallback),
    (SELECT count(*) FROM plan_eligible p WHERE p.used_fallback),
    (SELECT count(*) FROM context_eligible x WHERE x.used_fallback),
    (SELECT count(*) FROM anonymous_eligible x WHERE x.used_fallback),
    (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.org_id), '[]'::jsonb) FROM org_report o);
END;
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_batch(timestamptz, integer, uuid[], uuid[], uuid[], uuid[], boolean)
  FROM PUBLIC, anon, authenticated, service_role;

-- F01 / BLK-MAC-17. The shared retry helper cannot take SHARE ROW EXCLUSIVE.
-- Roll back the whole attempt before sleeping. Never queue behind a writer.
CREATE FUNCTION app.applicant_retention_lock_batch(
  p_qr boolean, p_bound boolean, p_anonymous boolean, p_plan boolean
) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_deadline constant timestamptz := clock_timestamp() + interval '1 second';
  v_remaining double precision;
BEGIN
  LOOP
    BEGIN
      LOCK TABLE public.platform_settings IN SHARE MODE NOWAIT;
      IF p_qr OR p_bound OR p_anonymous THEN
        LOCK TABLE public.organizations IN SHARE MODE NOWAIT;
      END IF;
      IF p_qr THEN
        -- Row locks cannot fence new cross-org memberships or bindings.
        LOCK TABLE public.contacts, public.lease_parties, public.org_members,
          app.b005_unit_qr_applicants, app.unit_bindings, app.b026_vendor_accounts
          IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      ELSIF p_bound THEN
        LOCK TABLE app.b005_unit_qr_applicants IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      END IF;
      IF p_qr OR p_bound OR p_anonymous THEN
        LOCK TABLE app.b005_unit_qr_contexts IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      END IF;
      IF p_qr THEN
        LOCK TABLE app.b005_unit_qr_contacts, app.b026_vendor_link_events IN SHARE ROW EXCLUSIVE MODE NOWAIT;
        -- Dispatch has no contact FK. Invitation status can change without an FK check.
        LOCK TABLE public.repair_vendor_jobs, public.invitations IN SHARE MODE NOWAIT;
      END IF;
      IF p_plan THEN
        LOCK TABLE public.pricing_apply_requests, app.b056_org_trials IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      END IF;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      v_remaining := extract(epoch FROM v_deadline - clock_timestamp());
      IF v_remaining <= 0 THEN RAISE; END IF;
      PERFORM pg_sleep(least(v_remaining, 0.02 + random() * 0.03));
      IF clock_timestamp() >= v_deadline THEN RAISE; END IF;
    END;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION app.applicant_retention_lock_batch(boolean, boolean, boolean, boolean)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.purge_due_applicants(p_count_only boolean DEFAULT true)
RETURNS TABLE(
  qr_count bigint, plan_count bigint, qr_context_count bigint, qr_anonymous_context_count bigint,
  qr_contact_count bigint, qr_contact_redaction_count bigint,
  qr_fallback_count bigint, plan_fallback_count bigint,
  qr_context_fallback_count bigint, qr_anonymous_context_fallback_count bigint, qr_by_org jsonb
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET timezone = 'UTC' SET lock_timeout = '1s' AS $$
DECLARE
  v_delete boolean := p_count_only IS FALSE;
  v_mode jsonb;
  v_now timestamptz;
  v_batch_limit constant integer := 100;
  v_batch record;
  v_recheck record;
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

  -- A timeout must be set before the outer SELECT starts. Changing a
  -- statement_timeout inside the function would not time the running SELECT.
  -- Also bound a stalled client's idle transaction, which holds the fences.
  IF v_delete THEN
    IF current_setting('app.applicant_retention_batch_started', true) = 'true' THEN
      RAISE EXCEPTION 'applicant purge requires one batch per transaction' USING ERRCODE = '25001';
    END IF;
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'applicant purge requires read committed' USING ERRCODE = '25001';
    END IF;
    IF coalesce((SELECT setting::bigint FROM pg_settings WHERE name = 'statement_timeout'), 0) NOT BETWEEN 1 AND 10000
       OR coalesce((SELECT setting::bigint FROM pg_settings WHERE name = 'idle_in_transaction_session_timeout'), 0) NOT BETWEEN 1 AND 10000
    THEN
      RAISE EXCEPTION 'applicant purge requires bounded statement and idle transaction timeouts' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Full visibility is necessary for cross-organization retention checks.
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY[
      'public.platform_settings'::regclass, 'public.organizations'::regclass, 'public.contacts'::regclass,
      'public.lease_parties'::regclass, 'public.org_members'::regclass,
      'public.audit_log'::regclass, 'app.b005_unit_qr_applicants'::regclass,
      'app.b005_unit_qr_contexts'::regclass, 'app.b005_unit_qr_contacts'::regclass,
      'app.b005_unit_qr_forms'::regclass, 'app.b005_unit_qr_selections'::regclass,
      'public.pricing_apply_requests'::regclass, 'app.b056_org_trials'::regclass,
      'app.unit_bindings'::regclass, 'app.b026_vendor_accounts'::regclass,
      'app.b026_vendor_link_events'::regclass, 'public.identity_documents'::regclass,
      'public.lease_signatures'::regclass, 'public.payments'::regclass, 'app.b017_occurrences'::regclass,
      'public.invoices'::regclass, 'public.ledger_entries'::regclass,
      'public.maintenance_tickets'::regclass, 'public.repair_vendor_jobs'::regclass, 'public.expenses'::regclass,
      'public.property_owners'::regclass, 'public.management_agreements'::regclass,
      'public.owner_statements'::regclass, 'public.bank_accounts'::regclass, 'public.meter_readings'::regclass,
      'public.invitations'::regclass, 'public.thread_participants'::regclass, 'public.messages'::regclass,
      'public.contact_channels'::regclass
    ]) AS rel(id) WHERE row_security_active(rel.id::oid)
  ) THEN
    RAISE EXCEPTION 'applicant purge requires unfiltered access' USING ERRCODE = '42501';
  END IF;

  v_now := clock_timestamp();
  SELECT * INTO v_batch FROM app.applicant_retention_batch(
    v_now, CASE WHEN v_delete THEN v_batch_limit END, NULL, NULL, NULL, NULL, NOT v_delete
  );

  IF v_delete AND (v_batch.qr_count + v_batch.plan_count + v_batch.qr_context_count + v_batch.qr_anonymous_context_count > 0) THEN
    PERFORM set_config('app.applicant_retention_batch_started', 'true', true);
    -- Fence only after the expensive discovery. Settings-first ordering
    -- matches the QR admission gateway. Fence org settings before applicant rows.
    PERFORM app.applicant_retention_lock_batch(
      v_batch.qr_count > 0, v_batch.qr_context_count > 0,
      v_batch.qr_anonymous_context_count > 0, v_batch.plan_count > 0
    );
    SELECT value INTO v_mode FROM public.platform_settings WHERE key = 'APPLICANT_PURGE_ENABLED';
    IF v_mode IS DISTINCT FROM '"on"'::jsonb THEN
      RAISE EXCEPTION 'applicant purge is disabled' USING ERRCODE = '42501';
    END IF;

    IF v_batch.qr_count > 0 THEN
      -- Parent key locks fence concurrent business-reference inserts and
      -- directory dependencies, including references added by future schema.
      PERFORM 1 FROM public.contacts c
      WHERE c.id IN (SELECT a.contact_id FROM app.b005_unit_qr_applicants a WHERE a.id = ANY(v_batch.qr_ids))
      ORDER BY c.id FOR UPDATE OF c NOWAIT;
    END IF;

    -- Prevent concurrent child creation for the selected contexts, without
    -- blocking writers to every form and selection in the database.
    IF v_batch.qr_context_count + v_batch.qr_anonymous_context_count > 0 THEN
      PERFORM 1 FROM app.b005_unit_qr_contexts x
      WHERE x.id = ANY(v_batch.context_ids) OR x.id = ANY(v_batch.anonymous_ids)
      ORDER BY x.id FOR UPDATE OF x NOWAIT;
    END IF;

    -- Fresh READ COMMITTED snapshot, exact bounded IDs. A newly protected
    -- row is omitted, never replaced by an unexamined candidate.
    SELECT * INTO v_recheck FROM app.applicant_retention_batch(
      v_now, v_batch_limit, v_batch.qr_ids, v_batch.plan_ids, v_batch.context_ids, v_batch.anonymous_ids, true
    );
    v_batch := v_recheck;

    IF v_batch.qr_context_count + v_batch.qr_anonymous_context_count > 0 THEN
      DELETE FROM app.b005_unit_qr_contexts WHERE id = ANY(v_batch.context_ids) OR id = ANY(v_batch.anonymous_ids);
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
      IF v_deleted <> v_batch.qr_context_count + v_batch.qr_anonymous_context_count THEN
        RAISE EXCEPTION 'applicant purge context count changed';
      END IF;
    END IF;
    IF v_batch.qr_count > 0 THEN
      DELETE FROM app.b005_unit_qr_applicants WHERE id = ANY(v_batch.qr_ids);
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
      IF v_deleted <> v_batch.qr_count THEN RAISE EXCEPTION 'applicant purge QR count changed'; END IF;
    END IF;
    IF v_batch.plan_count > 0 THEN
      DELETE FROM public.pricing_apply_requests WHERE id = ANY(v_batch.plan_ids);
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
      IF v_deleted <> v_batch.plan_count THEN RAISE EXCEPTION 'applicant purge plan count changed'; END IF;
    END IF;

    -- Preserve independently used contact rows and clear only QR-originated
    -- fields where no applicant remains. Never touch auth.users or profiles.
    IF v_batch.qr_contact_redaction_count > 0 THEN
      UPDATE public.contacts
      SET display_name = CASE WHEN id = ANY(v_batch.redact_name_ids) THEN '[redacted]' ELSE display_name END,
          phone_e164 = CASE WHEN id = ANY(v_batch.redact_phone_ids) THEN NULL ELSE phone_e164 END
      WHERE id = ANY(v_batch.redact_name_ids) OR id = ANY(v_batch.redact_phone_ids);
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
      IF v_deleted <> v_batch.qr_contact_redaction_count THEN RAISE EXCEPTION 'applicant purge redaction count changed'; END IF;
    END IF;

    -- Keep provenance tombstones so the existing DELETE audit remains masked.
    IF v_batch.qr_contact_count > 0 THEN
      DELETE FROM public.contacts WHERE id = ANY(v_batch.contact_ids);
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
      IF v_deleted <> v_batch.qr_contact_count THEN RAISE EXCEPTION 'applicant purge contact count changed'; END IF;
    END IF;
  END IF;

  RETURN QUERY SELECT v_batch.qr_count, v_batch.plan_count, v_batch.qr_context_count,
    v_batch.qr_anonymous_context_count, v_batch.qr_contact_count, v_batch.qr_contact_redaction_count,
    v_batch.qr_fallback_count, v_batch.plan_fallback_count, v_batch.qr_context_fallback_count,
    v_batch.qr_anonymous_context_fallback_count, v_batch.qr_by_org;
END;
$$;
REVOKE ALL ON FUNCTION public.purge_due_applicants(boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.purge_due_applicants(boolean) TO service_role;

COMMIT;
