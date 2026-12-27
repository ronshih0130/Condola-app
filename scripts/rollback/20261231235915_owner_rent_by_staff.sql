BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE OR REPLACE FUNCTION app.b010_record_confirmation(
  p_payment uuid,
  p_proxy_owner_confirmed boolean,
  p_source text
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_payment public.payments%ROWTYPE;
  v_environment text;
  v_live_org uuid;
  v_collector text;
  v_owner_contact uuid;
  v_staff boolean;
  v_owner boolean;
  v_via text;
  v_on_behalf uuid;
  v_id uuid;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  SELECT p.* INTO v_payment
  FROM public.payments p
  WHERE p.id=p_payment
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  SELECT o.environment::text, o.live_org_id
  INTO v_environment, v_live_org
  FROM public.organizations o
  WHERE o.id=v_payment.org_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  SELECT lc.collector, lc.owner_contact_id
  INTO v_collector, v_owner_contact
  FROM app.m176_payment_collector(v_payment.org_id,v_payment.id) lc;
  IF NOT FOUND THEN
    v_collector := 'management';
    v_owner_contact := NULL;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM app.b010_payment_contexts ctx
    WHERE ctx.tx_id=txid_current()
      AND ctx.actor_id=v_actor
      AND ctx.org_id=v_payment.org_id
      AND ctx.lease_id=v_payment.lease_id
      AND ctx.role IN ('admin','manager','accountant')
  ) INTO v_staff;

  SELECT EXISTS (
    SELECT 1 FROM public.contacts c
    WHERE c.org_id=v_payment.org_id
      AND c.id=v_owner_contact
      AND c.user_id=v_actor
      AND c.archived_at IS NULL
  ) INTO v_owner;

  -- Derive attribution from the collector and authenticated actor.
  IF v_collector='management' AND v_staff THEN
    v_via := 'management';
    v_on_behalf := NULL;
  ELSIF v_collector='owner' AND v_owner THEN
    v_via := 'owner_direct';
    v_on_behalf := NULL;
  ELSIF v_collector='owner' AND v_staff AND p_proxy_owner_confirmed IS TRUE THEN
    v_via := 'staff_proxy';
    v_on_behalf := v_owner_contact;
  ELSE
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  -- Called after the domain's submitted -> confirmed UPDATE in the same transaction.
  IF v_payment.status IS DISTINCT FROM 'confirmed' THEN
    RAISE EXCEPTION 'Payment transition unavailable' USING ERRCODE='23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM app.b010_payment_requirements r
    WHERE r.tx_id=txid_current()
      AND r.payment_id=p_payment
      AND r.kind='payment_confirmed'
      AND r.actor_id=v_actor
  ) THEN
    RAISE EXCEPTION 'Payment transition unavailable' USING ERRCODE='23514';
  END IF;

  IF p_source IS NULL OR p_source !~ '^[a-z_]{1,64}$' THEN
    RAISE EXCEPTION 'Invalid payment confirmation source' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('b010_confirm:'||p_payment::text,0));

  BEGIN
    INSERT INTO app.b010_payment_confirmations (
      org_id, payment_id, actor_user_id, on_behalf_of_owner_contact_id,
      confirmed_via, source, from_status, to_status, direct_owner_contact_id
    )
    VALUES (
      v_payment.org_id, p_payment, v_actor, v_on_behalf,
      v_via, p_source, 'submitted', 'confirmed',
      CASE WHEN v_via='owner_direct' AND EXISTS (
        SELECT 1 FROM app.m176_payment_attributions a
        WHERE a.org_id=v_payment.org_id AND a.payment_id=p_payment
      ) THEN v_owner_contact END
    )
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Payment already confirmed' USING ERRCODE='23505';
  END;

  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION app.b062_payment_records(p_org uuid,p_live uuid,p_env text,p_session uuid)
RETURNS TABLE(id uuid,property text,amount_minor text,currency text,months text[],actor_role text,actor_name text,confirmed_at text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF p_live IS NULL OR app.b062_owner_admitted(p_org,p_env,p_session,p_live) IS NOT TRUE THEN
   RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
 END IF;
 RETURN QUERY
 SELECT p.id,pr.name::text,p.amount_minor::text,btrim(p.currency::text),
   ARRAY(SELECT to_char(i.period_start,'YYYY-MM') FROM public.payment_allocations pa
     JOIN public.invoices i ON i.org_id=pa.org_id AND i.id=pa.invoice_id
     WHERE pa.org_id=p.org_id AND pa.payment_id=p.id ORDER BY i.due_date,i.created_at,i.id),
   a.actor_role,profile.display_name::text,to_char(p.confirmed_at AT TIME ZONE o.timezone,'YYYY-MM-DD HH24:MI')
 FROM public.payments p
 JOIN public.organizations o ON o.id=p.org_id
 JOIN public.properties pr ON pr.org_id=p.org_id AND pr.id=p.property_id
 JOIN app.b010_payment_confirmations a ON a.org_id=p.org_id AND a.payment_id=p.id
 CROSS JOIN LATERAL app.m176_lease_collector(p.org_id,p.lease_id) lc
 JOIN public.contacts c ON c.org_id=p.org_id AND c.id=lc.owner_contact_id
 LEFT JOIN public.profiles profile ON profile.id=a.actor_user_id
 WHERE p.org_id=p_org AND p.status='confirmed' AND p.source='tenant_portal'
   AND lc.collector='owner' AND c.user_id=auth.uid() AND c.is_owner AND c.archived_at IS NULL
   AND pr.archived_at IS NULL
   AND (a.direct_owner_contact_id=c.id OR a.on_behalf_of_owner_contact_id=c.id)
   AND EXISTS (SELECT 1 FROM public.property_owners po WHERE po.org_id=p_org
     AND po.property_id=p.property_id AND po.owner_contact_id=c.id
     AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date
     AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date))
 ORDER BY p.confirmed_at DESC,p.id;
END $$;

CREATE OR REPLACE FUNCTION app.b009_direct_write_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  v_login text := session_user::text;
  v_active text := coalesce(nullif(current_setting('role', true), 'none'), v_login);
  v_owner text := pg_get_userbyid((
    SELECT c.relowner FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'bank_transactions'
  ));
  v_old_org uuid;
  v_new_org uuid;
  v_enabled boolean;
BEGIN
  -- Trust only a login that is the table owner and has not switched role.
  -- The definer identity is not the invoker, so it is not consulted here.
  IF v_login = v_owner AND v_active = v_owner THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  LOCK TABLE public.platform_settings IN SHARE MODE;
  IF TG_OP <> 'INSERT' THEN v_old_org := OLD.org_id; END IF;
  IF TG_OP <> 'DELETE' THEN v_new_org := NEW.org_id; END IF;
  PERFORM 1 FROM public.organizations WHERE id IN (v_old_org, v_new_org) ORDER BY id FOR SHARE;
  SELECT EXISTS (
    SELECT 1 FROM public.organizations o
    JOIN public.platform_settings p ON p.key = 'bank_matching'
    WHERE o.id IN (v_old_org, v_new_org)
      AND o.feature_flags -> 'bank_matching' = 'true'::jsonb
      AND p.value -> 'enabled' = 'true'::jsonb
      AND jsonb_typeof(p.value -> 'allowed_org_ids') = 'array'
      AND p.value -> 'allowed_org_ids' @> jsonb_build_array(o.id::text)
  ) INTO v_enabled;
  IF v_enabled THEN
    RAISE EXCEPTION 'Bank matching requires audited server path' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;

DROP FUNCTION app.b074_record_owner(uuid,uuid);
DROP FUNCTION app.b074_owner_rent_enabled(uuid);
COMMIT;
