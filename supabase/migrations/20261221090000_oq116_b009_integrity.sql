-- OQ-116: authorize payment confirmation before transition validation.
-- B-009: require a complete request ID/digest pair. No existing rows are modified.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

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
  FROM app.b010_lease_collectors lc
  WHERE lc.org_id=v_payment.org_id AND lc.lease_id=v_payment.lease_id;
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
      confirmed_via, source, from_status, to_status
    )
    VALUES (
      v_payment.org_id, p_payment, v_actor, v_on_behalf,
      v_via, p_source, 'submitted', 'confirmed'
    )
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Payment already confirmed' USING ERRCODE='23505';
  END;

  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION app.b010_record_confirmation(uuid,boolean,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b010_record_confirmation(uuid,boolean,text) TO authenticated,service_role;

ALTER TABLE app.b009_decisions
  DROP CONSTRAINT b009_decisions_request_pair,
  ADD CONSTRAINT b009_decisions_request_pair
    CHECK ((request_id IS NULL AND request_digest IS NULL) OR
      (request_id IS NOT NULL AND request_digest IS NOT NULL AND request_digest ~ '^[0-9a-f]{64}$'));

COMMIT;
