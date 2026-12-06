-- B-074 slice A3 (MGT-143-AC3, Brand 3.0 frame R6-PHOTO 「拍照建立報修」; CoS 12/05 Q-M1):
-- request receipts for the staff photo-first repair, so a retried 「建立報修」 after a lost answer returns the same
-- repair and never creates a second one.
-- Additive, forward-only:
--   * one NEW private table app.b074_photo_repair_requests (RLS on, no grants to any client role);
--   * two NEW SECURITY DEFINER functions (search_path pinned, EXECUTE to authenticated and service_role only), called
--     inside the staff createTicket transaction, the same shape as B-010's payment command receipts;
--   * the NEW flag photo_repair_v1, seeded OFF without overwriting.
-- No existing object, grant, policy or data changes. Nothing is sent outside the app.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE app.b074_photo_repair_requests (
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  actor_id uuid NOT NULL,
  request_id uuid NOT NULL,
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  ticket_id uuid NOT NULL UNIQUE REFERENCES public.maintenance_tickets(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, actor_id, request_id)
);
ALTER TABLE app.b074_photo_repair_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b074_photo_repair_requests FROM PUBLIC, anon, authenticated, service_role;

-- One request key serializes a staff photo repair before the repair exists. Returns the repair an earlier attempt
-- with the same key created, or NULL. The same key with a different payload is refused (nothing is written).
CREATE FUNCTION app.b074_photo_repair_lookup(p_org uuid, p_request uuid, p_digest text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_actor uuid := auth.uid(); v_ticket uuid; v_digest text;
BEGIN
  IF v_actor IS NULL OR p_org IS NULL OR p_request IS NULL OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Photo repair unavailable' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('b074:photo:' || p_org::text || ':' || v_actor::text || ':' || p_request::text, 0));
  SELECT r.ticket_id, r.payload_digest INTO v_ticket, v_digest FROM app.b074_photo_repair_requests r
   WHERE r.org_id = p_org AND r.actor_id = v_actor AND r.request_id = p_request;
  IF v_ticket IS NOT NULL AND v_digest IS DISTINCT FROM p_digest THEN
    RAISE EXCEPTION 'Photo repair request reused' USING ERRCODE = '23505';
  END IF;
  RETURN v_ticket;
END $$;
REVOKE ALL ON FUNCTION app.b074_photo_repair_lookup(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.b074_photo_repair_lookup(uuid, uuid, text) TO authenticated, service_role;

-- Binds the key to a repair this same transaction just created (created_at defaults to now(), the transaction's
-- start time), reported by this same user in this organization. Any other repair is refused, so the receipt cannot
-- point at someone else's (or an older) repair; ticket_id is UNIQUE, so a repair carries at most one key.
CREATE FUNCTION app.b074_photo_repair_store(p_org uuid, p_request uuid, p_digest text, p_ticket uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_actor uuid := auth.uid();
BEGIN
  IF v_actor IS NULL OR p_org IS NULL OR p_request IS NULL OR p_ticket IS NULL OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$'
     OR NOT EXISTS (SELECT 1 FROM public.maintenance_tickets t
       WHERE t.id = p_ticket AND t.org_id = p_org AND t.reported_by_user = v_actor
         AND t.created_at = pg_catalog.now()) THEN
    RAISE EXCEPTION 'Photo repair unavailable' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.b074_photo_repair_requests (org_id, actor_id, request_id, payload_digest, ticket_id)
  VALUES (p_org, v_actor, p_request, p_digest, p_ticket);
END $$;
REVOKE ALL ON FUNCTION app.b074_photo_repair_store(uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.b074_photo_repair_store(uuid, uuid, text, uuid) TO authenticated, service_role;

INSERT INTO public.platform_settings (key, value)
VALUES ('photo_repair_v1', '{"enabled":false,"allowed_org_ids":[]}'::jsonb)
ON CONFLICT (key) DO NOTHING;

COMMIT;
