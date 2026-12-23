-- PLT-77-AC3, the notice half: when a wrong join is cancelled, this contact's LINE link ends and nothing
-- that was waiting for it goes out, in the same transaction as the cut (app.plt77_detach_contact calls
-- app.plt77_detach_effects). Only this contact: the login keeps its LINE sign-in, its other contacts and its staff role. A
-- contact that is also a vendor keeps its vendor link and vendor notices.
-- A row a sender holds right now is skipped, never waited for: every sender compares the contact's account
-- again before it calls the provider, and that account is already gone.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION app.plt77_drop_notices(p_org uuid, p_contact uuid, p_user uuid, p_cancellation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE v_by uuid; v_link uuid; v_notices uuid[]; v_attempts uuid[]; r record;
BEGIN
  SELECT x.cancelled_by INTO STRICT v_by FROM app.plt77_join_cancellations x
   WHERE x.org_id = p_org AND x.id = p_cancellation AND x.contact_id = p_contact AND x.user_id = p_user;

  -- The same write as the person's own unlink. The recipient id kept for sending goes with it (b137_link_purge),
  -- and the next person can link their own LINE account.
  FOR v_link IN
    UPDATE public.line_account_links SET status = 'unlinked', unlinked_at = now(), notification_opt_in = false
     WHERE org_id = p_org AND contact_id = p_contact AND status IN ('pending','linked','blocked') AND unlinked_at IS NULL
       AND persona IS DISTINCT FROM 'vendor'
    RETURNING id
  LOOP
    INSERT INTO public.audit_log(org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, reason)
    VALUES (p_org, v_by, 'app', 'b033_line_events', v_link, 'update', 'line_unlink', 'join_cancelled');
  END LOOP;

  -- The helper's group link that waits for, or was made by, this person's LINE account on this contact's leases.
  -- The helper locks this row before the lease, and here the lease is already held: never wait for it. A busy row
  -- refuses this attempt (55P03), nothing is written, and the server tries again.
  UPDATE app.helper_group_setups SET ended_at = now() WHERE id IN (
    SELECT s.id FROM app.helper_group_setups s JOIN app.b033_line_identities i ON i.id = s.line_identity_id AND i.user_id = p_user
      JOIN app.plt77_join_cancellations x ON x.id = p_cancellation AND s.lease_id = ANY(x.tenant_lease_ids)
     WHERE s.org_id = p_org AND s.ended_at IS NULL FOR NO KEY UPDATE OF s NOWAIT);

  -- Half-finished joins, LINE links and Email codes for this contact cannot be completed any more.
  UPDATE app.b033_line_flows SET consumed_at = clock_timestamp() WHERE id IN (
    SELECT f.id FROM app.b033_line_flows f WHERE f.org_id = p_org AND f.contact_id = p_contact
      AND f.kind IN ('invite','bind') AND f.persona <> 'vendor' AND f.consumed_at IS NULL FOR UPDATE SKIP LOCKED);
  UPDATE app.plt59_email_codes c SET voided_at = clock_timestamp() FROM public.invitations i
   WHERE i.id = c.invitation_id AND i.org_id = p_org AND i.contact_id = p_contact AND i.kind IN ('owner','tenant')
     AND c.voided_at IS NULL AND c.consumed_at IS NULL;
  UPDATE app.plt59_liff_handoffs h SET voided_at = clock_timestamp() FROM public.invitations i
   WHERE i.id = h.invitation_id AND i.org_id = p_org AND i.contact_id = p_contact AND i.kind IN ('owner','tenant')
     AND h.voided_at IS NULL AND h.used_at IS NULL;

  -- The switches were that person's choice; the next person starts with the usual ones.
  DELETE FROM app.b120_handoff_preferences WHERE org_id = p_org AND contact_id = p_contact AND persona IN ('tenant','owner');

  -- Waiting notices, whichever sender owns them. A sent one stays recorded as sent.
  SELECT coalesce(array_agg(n.id), '{}') INTO v_notices FROM (
    SELECT id FROM public.notifications WHERE org_id = p_org AND recipient_contact_id = p_contact
      AND status = 'queued' AND event_type NOT LIKE 'dispatch\_%' FOR UPDATE SKIP LOCKED) n;
  UPDATE public.notifications SET status = 'cancelled' WHERE org_id = p_org AND id = ANY(v_notices);

  UPDATE app.b037_rent_push_claims SET state = 'suppressed', reason = 'join_cancelled', updated_at = clock_timestamp()
   WHERE claim_id IN (SELECT c.claim_id FROM app.b037_rent_push_claims c WHERE c.org_id = p_org
     AND c.recipient_contact_id = p_contact AND c.state = 'claimed' FOR UPDATE SKIP LOCKED);
  UPDATE app.b038_repair_pushes SET state = 'done', outcome = 'withheld', reason = 'join_cancelled', completed_at = now(), retry_after = NULL
   WHERE notification_id IN (SELECT q.notification_id FROM app.b038_repair_pushes q WHERE q.org_id = p_org
     AND q.recipient_contact_id = p_contact AND q.state = 'queued' FOR UPDATE SKIP LOCKED);
  UPDATE app.b028_recipient_claims SET state = 'skipped', completed_at = clock_timestamp()
   WHERE id IN (SELECT c.id FROM app.b028_recipient_claims c WHERE c.org_id = p_org
     AND c.contact_id = p_contact AND c.state = 'queued' FOR UPDATE SKIP LOCKED);

  SELECT coalesce(array_agg(a.id), '{}') INTO v_attempts FROM (
    SELECT t.id FROM app.b028_delivery_attempts t WHERE t.org_id = p_org AND t.status = 'queued' AND (
      t.recipient_key IN ('tenant:' || p_contact, 'owner:' || p_contact)
      OR (t.source_kind = 'line_notification' AND t.source_id = ANY(v_notices))
      OR (t.source_kind = 'b120_handoff' AND EXISTS (SELECT 1 FROM app.b120_handoff_recipients h
        WHERE h.org_id = p_org AND h.id = t.source_id AND h.contact_id = p_contact AND h.persona IN ('tenant','owner')))
      OR (t.source_kind = 'b136_rent' AND EXISTS (SELECT 1 FROM app.b136_rent_admissions m
        WHERE m.org_id = p_org AND m.id = t.source_id AND m.contact_id = p_contact))
      OR (t.source_kind = 'invitation' AND EXISTS (SELECT 1 FROM public.invitations i
        WHERE i.org_id = p_org AND i.id = t.source_id AND i.contact_id = p_contact AND i.kind IN ('owner','tenant'))))
    FOR UPDATE SKIP LOCKED) a;
  UPDATE app.b028_delivery_attempts SET status = 'failed', failure_code = 'join_cancelled', updated_at = clock_timestamp()
   WHERE id = ANY(v_attempts);
  UPDATE app.b120_handoff_deliveries SET status = 'suppressed', reason = 'join_cancelled'
   WHERE claim_id IN (SELECT d.claim_id FROM app.b120_handoff_deliveries d
     JOIN app.b120_handoff_recipients h ON h.org_id = d.org_id AND h.id = d.recipient_id
    WHERE d.org_id = p_org AND h.contact_id = p_contact AND h.persona IN ('tenant','owner')
      AND (d.status = 'pending' OR (d.status = 'email' AND d.email_attempt_id = ANY(v_attempts))) FOR UPDATE OF d SKIP LOCKED);
  UPDATE public.deliveries SET status = 'skipped', error = 'join_cancelled'
   WHERE org_id = p_org AND status = 'queued' AND notification_id = ANY(v_notices);

  -- A push that was reserved but never tried gives its place in the monthly count back (B-033 order: budget,
  -- channel, reservation). Otherwise its deadline would turn it into an Email.
  FOR r IN SELECT x.claim_id, x.line_channel_id, x.period_month FROM app.b033_push_reservations x
    WHERE x.org_id = p_org AND x.notification_id = ANY(v_notices) AND x.status = 'reserved'
      AND x.attempt_count = 0 AND NOT x.has_unknown ORDER BY x.claim_id FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE app.b033_org_push_budgets SET reserved = reserved - 1
     WHERE org_id = p_org AND line_channel_id = r.line_channel_id AND period_month = r.period_month;
    UPDATE public.line_push_usage SET reserved_count = reserved_count - 1, updated_at = now()
     WHERE line_channel_id = r.line_channel_id AND period_month = r.period_month;
    UPDATE app.b033_push_reservations SET status = 'released', completed_at = now(), owner_token = NULL WHERE claim_id = r.claim_id;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_drop_notices(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION app.plt77_detach_effects(p_org uuid, p_contact uuid, p_user uuid, p_cancellation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.plt77_drop_notices(p_org, p_contact, p_user, p_cancellation);
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_detach_effects(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
