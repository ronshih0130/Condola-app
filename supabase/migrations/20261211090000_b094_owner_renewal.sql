-- B-094 RO-RENEW R1 (OWN-36-AC1 「每次都問我」, AC2 signed-renewal notice, AC3 tenant move-out notice, AC4 in-app only;
-- Brand 3.0 frame RO-RENEW, Ron 2026-11-15; CoS 12/05 「RO-RENEW approved, build next」).
-- Additive, forward-only:
--   * the NEW flag owner_renewal_v1, seeded OFF without overwriting;
--   * two NEW private helpers (no EXECUTE for any role) and two NEW service-only SECURITY DEFINER gateways
--     (search_path pg_catalog, pg_temp; EXECUTE to service_role only), the B-091 owner-gateway shape:
--       app.b094_owner_renewal_home   — the owner's own questions and notice lines on 首頁;
--       app.b094_owner_renewal_answer — the owner's answer, written into the EXISTING B-071 owner intent stream
--                                       (party_key 'owner:<contact>', origin/source 'owner_app', persona 'owner').
-- No existing object, grant, policy or data changes. Nothing is sent outside the app.
-- R1 decisions (recommended to the CoS 12/05; each is local to this file):
--   * Ask only under the owner's rule 「每次都問我」 (ask_every_time). The lower-rent question for
--     delegate_unless_lower needs a stored staff proposal and is R2.
--   * 不續租 from the owner is an intent only: no planned move-out date and no move-out notice row.
--   * 尚未決定 keeps the question on 首頁; 要續租 / 不續租 remove it (a later change goes through the company).
--   * Each owner answers their own stream only; ownership is current today in the organization's timezone with an
--     exclusive effective_to (the B-091 / PR-015 convention).
--   * Signed-renewal notice: a successor lease (previous_lease_id) that app.b001s3b_lease_signed accepts, shown until
--     30 days after the renewed term starts. Move-out notice: the current active tenant-given notice
--     (app.read_effective_move_out_notice declined = true), shown until the planned move-out date.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

INSERT INTO public.platform_settings (key, value)
VALUES ('owner_renewal_v1', '{"enabled":false,"allowed_org_ids":[]}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- owner_renewal_v1 AND owner_rules (the rule decides whether to ask), each as org flag + platform allowlist.
-- Anything missing or malformed is OFF. brand_v3 is checked by the application before any call.
CREATE FUNCTION app.b094_renewal_enabled(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT count(*) = 2 FROM public.organizations o
    JOIN public.platform_settings f ON f.key IN ('owner_renewal_v1', 'owner_rules')
   WHERE o.id = p_org AND o.feature_flags -> f.key = 'true'::jsonb
     AND f.value -> 'enabled' = 'true'::jsonb AND jsonb_typeof(f.value -> 'allowed_org_ids') = 'array'
     AND f.value -> 'allowed_org_ids' @> jsonb_build_array(p_org::text)
$$;
REVOKE ALL ON FUNCTION app.b094_renewal_enabled(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The B-091 owner admission: the pinned org/env tuple, a live session, and exactly one owner contact of the actor
-- that currently owns a non-archived property in this organization (PR-015). Raises 42501 otherwise.
-- Returns NULL when the feature is OFF (after the identity checks, as b091_owner_rule_view).
CREATE FUNCTION app.b094_renewal_owner(p_org uuid, p_live uuid, p_env text, p_session uuid, OUT actor uuid, OUT owner_id uuid, OUT today date)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE owners integer;
BEGIN
  IF current_setting('app.active_org_id', true) IS DISTINCT FROM p_org::text
     OR current_setting('app.env', true) IS DISTINCT FROM p_env
     OR NOT EXISTS (
       SELECT 1 FROM public.organizations o
         JOIN public.organizations live ON live.id = p_live AND live.environment = 'live' AND live.live_org_id IS NULL
        WHERE o.id = p_org AND o.environment::text = p_env
          AND ((p_env = 'live' AND o.id = p_live AND o.live_org_id IS NULL) OR (p_env = 'sandbox' AND o.live_org_id = p_live))) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT x.user_id INTO actor FROM public.auth_sessions x
   WHERE x.id = p_session AND x.revoked_at IS NULL AND x.expires_at > clock_timestamp() FOR SHARE;
  IF actor IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date INTO today FROM public.organizations o WHERE o.id = p_org;
  IF today IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  IF NOT app.b094_renewal_enabled(p_org) THEN actor := NULL; RETURN; END IF;
  SELECT count(DISTINCT c.id), min(c.id::text)::uuid INTO owners, owner_id FROM public.contacts c
   WHERE c.org_id = p_org AND c.user_id = actor AND c.is_owner AND c.archived_at IS NULL
     AND EXISTS (SELECT 1 FROM public.property_owners po
                   JOIN public.properties pr ON pr.org_id = po.org_id AND pr.id = po.property_id
                  WHERE po.org_id = c.org_id AND po.owner_contact_id = c.id AND pr.archived_at IS NULL
                    AND po.effective_from <= today AND (po.effective_to IS NULL OR po.effective_to > today));
  IF owners <> 1 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
END $$;
REVOKE ALL ON FUNCTION app.b094_renewal_owner(uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- OWN-36-AC1..AC3 reader for 首頁. NULL when OFF. Only leases on properties this owner owns today.
CREATE FUNCTION app.b094_owner_renewal_home(p_org uuid, p_live uuid, p_env text, p_session uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who record; rule text; questions jsonb; renewed jsonb; move_outs jsonb;
BEGIN
  SELECT * INTO who FROM app.b094_renewal_owner(p_org, p_live, p_env, p_session);
  IF who.actor IS NULL THEN RETURN NULL; END IF;
  SELECT coalesce((SELECT r.renewal_rule FROM app.b091_owner_rule_revisions r
                    WHERE r.org_id = p_org AND r.owner_contact_id = who.owner_id ORDER BY r.revision DESC LIMIT 1), 'delegate_notify')
    INTO rule;
  WITH owned AS (
    SELECT DISTINCT pr.id, pr.name FROM public.property_owners po
      JOIN public.properties pr ON pr.org_id = po.org_id AND pr.id = po.property_id AND pr.archived_at IS NULL
     WHERE po.org_id = p_org AND po.owner_contact_id = who.owner_id
       AND po.effective_from <= who.today AND (po.effective_to IS NULL OR po.effective_to > who.today)
  ), named AS (
    SELECT l.*, owned.name AS property_name, u.label AS unit_label, rm.label AS room_label,
      (SELECT ct.display_name FROM public.lease_parties lp JOIN public.contacts ct ON ct.org_id = lp.org_id AND ct.id = lp.contact_id
        WHERE lp.org_id = l.org_id AND lp.lease_id = l.id AND lp.role = 'primary' ORDER BY ct.id LIMIT 1) AS tenant
      FROM public.leases l JOIN owned ON owned.id = l.property_id
      LEFT JOIN public.units u ON u.org_id = l.org_id AND u.id = l.unit_id
      LEFT JOIN public.rooms rm ON rm.org_id = l.org_id AND rm.id = l.target_room_id
     WHERE l.org_id = p_org
  )
  SELECT
    coalesce((SELECT jsonb_agg(jsonb_build_object('leaseId', q.id, 'tenant', q.tenant, 'endDate', q.end_date, 'property', q.property_name,
        'unit', q.unit_label, 'room', q.room_label, 'revision', coalesce(h.current_revision, 0), 'undecided', coalesce(v.choice = 'undecided', false))
        ORDER BY q.end_date, q.id)
      FROM named q
      LEFT JOIN app.lease_party_intents h ON h.org_id = q.org_id AND h.lease_id = q.id AND h.party_key = 'owner:' || who.owner_id::text
      LEFT JOIN app.lease_party_intent_versions v ON v.org_id = h.org_id AND v.lease_id = h.lease_id AND v.party_key = h.party_key AND v.revision = h.current_revision
      LEFT JOIN LATERAL app.read_effective_move_out_notice(q.org_id, q.id, who.today) n ON true
     WHERE rule = 'ask_every_time'
       AND q.status = 'active' AND q.start_date <= who.today AND q.end_date BETWEEN who.today AND who.today + 60
       AND q.terminated_on IS NULL AND (q.moved_out_on IS NULL OR q.moved_out_on > who.today)
       AND q.renewal_status IS DISTINCT FROM 'renewed' AND n.planned_on IS NULL
       AND (v.choice IS NULL OR v.choice = 'undecided')
       AND NOT EXISTS (SELECT 1 FROM app.b071_open_staff_actions f WHERE f.org_id = q.org_id AND f.lease_id = q.id AND f.kind IN ('renewal_drafted', 'handover_scheduled'))
       AND NOT EXISTS (SELECT 1 FROM public.leases s WHERE s.org_id = q.org_id AND s.previous_lease_id = q.id AND s.status <> 'cancelled')), '[]'::jsonb),
    coalesce((SELECT jsonb_agg(jsonb_build_object('leaseId', s.id, 'tenant', s.tenant, 'endDate', s.end_date, 'property', s.property_name,
        'unit', s.unit_label, 'room', s.room_label, 'rentMinor', s.rent_amount_minor::text, 'frequency', s.rent_frequency,
        'currency', s.currency, 'minorUnit', cu.minor_unit) ORDER BY s.start_date DESC, s.id)
      FROM named s JOIN public.currencies cu ON cu.code = s.currency
     WHERE s.previous_lease_id IS NOT NULL AND s.status IN ('pending_signature', 'active')
       AND s.start_date >= who.today - 30 AND app.b001s3b_lease_signed(p_org, s.id)), '[]'::jsonb),
    coalesce((SELECT jsonb_agg(jsonb_build_object('leaseId', m.id, 'tenant', m.tenant, 'plannedOn', n.planned_on, 'property', m.property_name,
        'unit', m.unit_label, 'room', m.room_label) ORDER BY n.planned_on, m.id)
      FROM named m CROSS JOIN LATERAL app.read_effective_move_out_notice(m.org_id, m.id, who.today) n
     WHERE m.status = 'active' AND n.declined IS TRUE AND n.planned_on >= who.today), '[]'::jsonb)
  INTO questions, renewed, move_outs;
  RETURN jsonb_build_object('rule', rule, 'today', who.today, 'questions', questions, 'renewed', renewed, 'moveOuts', move_outs);
END $$;
REVOKE ALL ON FUNCTION app.b094_owner_renewal_home(uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b094_owner_renewal_home(uuid, uuid, text, uuid) TO service_role;

-- OWN-36-AC1 writer. Statuses: saved | not_found | conflict | invalid | disabled (and a replay of a saved request).
-- Denials raise 42501 and write nothing. Lock order: the request key, then B-071's archive advisory and renewal
-- context (lease, owners, parties, intents, notices), then the B-091 set (session, the actor's owner contacts, the
-- org/live rows, the flag rows); every admission decision afterwards.
CREATE FUNCTION app.b094_owner_renewal_answer(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid,
  p_lease uuid, p_expected integer, p_choice text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who record; l public.leases; party text; h app.lease_party_intents; v app.lease_party_intent_versions; n record;
  rule text; payload jsonb; receipt app.lease_intent_receipts; rev integer; result jsonb; target uuid;
BEGIN
  IF p_org IS NULL OR p_request IS NULL OR p_lease IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('b094/owner-renewal/' || p_org::text || '/' || p_request::text, 0));
  PERFORM app.b071_lock_context(p_org, p_lease);
  -- The B-091 lock set before any admission decision: the session row, the actor's owner contacts (B-091's rule
  -- writer holds these FOR UPDATE, so a rule change and an answer serialize), the org/live rows and both flag rows.
  SELECT x.user_id INTO target FROM public.auth_sessions x WHERE x.id = p_session FOR SHARE;
  PERFORM 1 FROM public.contacts c WHERE c.org_id = p_org AND c.user_id = target AND c.is_owner ORDER BY c.id FOR SHARE;
  PERFORM 1 FROM public.organizations o WHERE o.id IN (p_org, p_live) ORDER BY o.id FOR SHARE;
  PERFORM 1 FROM public.platform_settings f WHERE f.key IN ('owner_renewal_v1', 'owner_rules') ORDER BY f.key FOR SHARE;
  SELECT * INTO who FROM app.b094_renewal_owner(p_org, p_live, p_env, p_session);
  IF who.actor IS NULL THEN RETURN jsonb_build_object('status', 'disabled'); END IF;
  payload := jsonb_build_array('b094-renew-v1', p_lease, p_expected, p_choice);
  SELECT * INTO receipt FROM app.lease_intent_receipts WHERE org_id = p_org AND actor_user_id = who.actor AND request_id = p_request FOR UPDATE;
  IF FOUND THEN
    IF receipt.payload = payload THEN RETURN receipt.result || '{"replayed":true}'::jsonb; END IF;
    RETURN jsonb_build_object('status', 'conflict');
  END IF;
  IF p_choice IS NULL OR p_choice NOT IN ('renew', 'decline', 'undecided') OR p_expected IS NULL OR p_expected < 0 THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  SELECT * INTO l FROM public.leases WHERE org_id = p_org AND id = p_lease;
  -- The lease's property must be one this owner contact owns today (B-091 dates); anything else is not theirs.
  IF l.id IS NULL OR NOT EXISTS (SELECT 1 FROM public.property_owners po
       JOIN public.properties pr ON pr.org_id = po.org_id AND pr.id = po.property_id AND pr.archived_at IS NULL
      WHERE po.org_id = p_org AND po.property_id = l.property_id AND po.owner_contact_id = who.owner_id
        AND po.effective_from <= who.today AND (po.effective_to IS NULL OR po.effective_to > who.today)) THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  SELECT coalesce((SELECT r.renewal_rule FROM app.b091_owner_rule_revisions r
                    WHERE r.org_id = p_org AND r.owner_contact_id = who.owner_id ORDER BY r.revision DESC LIMIT 1), 'delegate_notify')
    INTO rule;
  party := 'owner:' || who.owner_id::text;
  SELECT * INTO h FROM app.lease_party_intents WHERE org_id = p_org AND lease_id = p_lease AND party_key = party;
  SELECT * INTO v FROM app.lease_party_intent_versions WHERE org_id = p_org AND lease_id = p_lease AND party_key = party AND revision = h.current_revision;
  SELECT * INTO n FROM app.read_effective_move_out_notice(p_org, p_lease, who.today);
  -- The same conditions as the reader's question: anything else means the question is no longer on 首頁.
  IF rule <> 'ask_every_time' OR l.status <> 'active' OR l.start_date > who.today OR l.end_date IS NULL
     OR l.end_date < who.today OR l.end_date > who.today + 60 OR l.terminated_on IS NOT NULL OR l.moved_out_on <= who.today
     OR l.renewal_status IS NOT DISTINCT FROM 'renewed' OR n.planned_on IS NOT NULL
     OR EXISTS (SELECT 1 FROM app.b071_open_staff_actions f WHERE f.org_id = p_org AND f.lease_id = p_lease AND f.kind IN ('renewal_drafted', 'handover_scheduled'))
     OR EXISTS (SELECT 1 FROM public.leases s WHERE s.org_id = p_org AND s.previous_lease_id = p_lease AND s.status <> 'cancelled') THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  IF p_expected IS DISTINCT FROM coalesce(h.current_revision, 0) OR (v.choice IS NOT NULL AND v.choice <> 'undecided') THEN
    RETURN jsonb_build_object('status', 'conflict', 'revision', coalesce(h.current_revision, 0));
  END IF;
  rev := coalesce(h.current_revision, 0) + 1;
  IF h.lease_id IS NULL THEN
    INSERT INTO app.lease_party_intents (org_id, lease_id, party_key, side, party_contact_id, origin, answerer_user_id, answerer_contact_id, current_revision)
    VALUES (p_org, p_lease, party, 'owner', who.owner_id, 'owner_app', who.actor, who.owner_id, rev);
  ELSE
    UPDATE app.lease_party_intents SET current_revision = rev,
      answerer_user_id = coalesce(answerer_user_id, who.actor), answerer_contact_id = coalesce(answerer_contact_id, who.owner_id)
     WHERE org_id = p_org AND lease_id = p_lease AND party_key = party;
  END IF;
  INSERT INTO app.lease_party_intent_versions (org_id, lease_id, revision, choice, operation, source, recorder_user_id, stated_on, predecessor, party_key, staff_channel)
  VALUES (p_org, p_lease, rev, p_choice, CASE WHEN v.choice IS NULL THEN 'answer' ELSE 'change' END, 'owner_app', who.actor, who.today,
          CASE WHEN rev > 1 THEN rev - 1 END, party, NULL);
  INSERT INTO app.lease_intent_audit (org_id, lease_id, actor_user_id, persona, operation, old_revision, new_revision, request_id, changed_fields, party_key)
  VALUES (p_org, p_lease, who.actor, 'owner', CASE WHEN v.choice IS NULL THEN 'answer' ELSE 'change' END, h.current_revision, rev, p_request,
          jsonb_build_object('choice', p_choice, 'source', 'owner_app'), party);
  INSERT INTO public.audit_log (org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, new_row, request_id)
  VALUES (p_org, who.actor, 'owner', 'lease_party_intents', p_lease::text, 'insert', 'renewal_intent_saved',
          jsonb_build_object('leaseId', p_lease, 'partyKey', party, 'revision', rev, 'choice', p_choice, 'source', 'owner_app'), p_request::text);
  result := jsonb_build_object('status', 'saved', 'revision', rev, 'choice', p_choice);
  INSERT INTO app.lease_intent_receipts (org_id, actor_user_id, request_id, lease_id, payload, result)
  VALUES (p_org, who.actor, p_request, p_lease, payload, result);
  RETURN result || '{"replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b094_owner_renewal_answer(uuid, uuid, text, uuid, uuid, uuid, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b094_owner_renewal_answer(uuid, uuid, text, uuid, uuid, uuid, integer, text) TO service_role;

COMMIT;
