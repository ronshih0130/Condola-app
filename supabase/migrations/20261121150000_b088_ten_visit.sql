-- B-088 TEN-VISIT (TEN-56-AC1…AC4, TEN-56-AC9; RT-REPAIR-NEW, RT-REPAIR, RT-HOME card). Design note r4 (Codex-reviewed).
-- * The tenant's visit choice when reporting (我會在家 + slots, or 授權進入 with optional slots), recorded per repair with
--   who and when; 授權進入 can be withdrawn at any time, which switches the repair to 在家 with at least one slot.
-- * The tenant's answer to a vendor-proposed time (B-013 vendor_proposed): 「可以」 (accepted) or 「換個時間」
--   (change_requested with slot kinds only, never a date). Agreement on the tenant side exists only through the
--   tenant's own 「可以」 on that same proposal; a staff company_confirmed row is never read as tenant agreement.
-- * New objects only: two new append-only app tables (RLS on, no policies, no grants; immutable rows), three
--   service-only SECURITY DEFINER gateways, five internal helpers and the tenant_visit flag seeded OFF. app.b013_repair_appointments and its writers are unchanged
--   and never written here; maintenance_tickets is only row-locked (FOR UPDATE), the same lock the B-013 appointment
--   writers take through app.b013_lock_version, so tenant, vendor and staff writes on one repair serialize.
-- Gate (CEO ruling on Q5, 2026-11-21 16:55 PST; PR-008 pattern): the item's own default-OFF flag tenant_visit
-- (organizations.feature_flags.tenant_visit = true AND platform_settings.tenant_visit enabled with this organization in
-- allowed_org_ids; seeded OFF below, never overwritten) AND effective brand_v3 (feature_flags brand_v3 plus brand_v2 or the
-- caller's BRAND_V2 env, the predicate of 20261115180000_b101_vendor_line_match.sql:51-52). Both must be ON for any
-- write or read; OFF writers answer rejected_disabled and the reader NULL.
-- 0 outbound: nothing here sends or queues a message.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Slot kinds in canonical order, distinct, no NULLs, one dimension; '{}' is valid (授權進入 may have no slots).
CREATE FUNCTION app.b088_slots_ok(p_slots text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(p_slots IS NOT NULL AND (cardinality(p_slots)=0 OR array_ndims(p_slots)=1) AND p_slots = ARRAY(
  SELECT k.kind FROM unnest(ARRAY['weekday_day','weekday_evening','weekend']::text[]) WITH ORDINALITY AS k(kind,n)
  WHERE k.kind = ANY(p_slots) ORDER BY k.n), false)
$$;
REVOKE ALL ON FUNCTION app.b088_slots_ok(text[]) FROM PUBLIC,anon,authenticated,service_role;

-- The who/when/revocable record. The current choice is the latest row by (occurred_at, id).
CREATE TABLE app.b088_visit_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL,
 ticket_id uuid NOT NULL,
 lease_id uuid NOT NULL,
 choice text NOT NULL CHECK (choice IN ('home','authorised_entry')),
 slots text[] NOT NULL DEFAULT '{}' CHECK (app.b088_slots_ok(slots)),
 reason text NOT NULL CHECK (reason IN ('reported','authorisation_withdrawn')),
 actor_user_id uuid NOT NULL,
 actor_contact_id uuid NOT NULL,
 request_id uuid NOT NULL,
 occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK (choice = 'authorised_entry' OR cardinality(slots) >= 1),
 CHECK (reason <> 'authorisation_withdrawn' OR choice = 'home'),
 UNIQUE (actor_user_id, request_id),
 UNIQUE (org_id, ticket_id, id),
 FOREIGN KEY (org_id, ticket_id) REFERENCES public.maintenance_tickets(org_id, id) ON DELETE RESTRICT,
 FOREIGN KEY (org_id, lease_id) REFERENCES public.leases(org_id, id) ON DELETE RESTRICT,
 FOREIGN KEY (org_id, actor_contact_id) REFERENCES public.contacts(org_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX b088_visit_events_one_report ON app.b088_visit_events(ticket_id) WHERE reason = 'reported';
CREATE INDEX b088_visit_events_ticket ON app.b088_visit_events(org_id, ticket_id, occurred_at DESC, id DESC);

-- The tenant's answers to one vendor proposal: at most one 「可以」 and one 「換個時間」 each.
CREATE TABLE app.b088_time_responses (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL,
 ticket_id uuid NOT NULL,
 version_id uuid NOT NULL,
 appointment_id uuid NOT NULL,
 response text NOT NULL CHECK (response IN ('accepted','change_requested')),
 slots text[] NOT NULL DEFAULT '{}' CHECK (app.b088_slots_ok(slots)),
 actor_user_id uuid NOT NULL,
 actor_contact_id uuid NOT NULL,
 request_id uuid NOT NULL,
 occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK ((response = 'accepted' AND cardinality(slots) = 0) OR (response = 'change_requested' AND cardinality(slots) >= 1)),
 UNIQUE (appointment_id, response),
 UNIQUE (actor_user_id, request_id),
 FOREIGN KEY (org_id, ticket_id, version_id, appointment_id)
  REFERENCES app.b013_repair_appointments(org_id, ticket_id, version_id, id) ON DELETE RESTRICT,
 FOREIGN KEY (org_id, actor_contact_id) REFERENCES public.contacts(org_id, id) ON DELETE RESTRICT
);
CREATE INDEX b088_time_responses_ticket ON app.b088_time_responses(org_id, ticket_id, occurred_at DESC, id DESC);

ALTER TABLE app.b088_visit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b088_time_responses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b088_visit_events FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON app.b088_time_responses FROM PUBLIC,anon,authenticated,service_role;
-- Append-only history: the existing B-013 immutable-row function (as 20261106220000_b026_vendor_accounts.sql:39).
CREATE TRIGGER b088_immutable_row BEFORE UPDATE OR DELETE ON app.b088_visit_events
 FOR EACH ROW EXECUTE FUNCTION app.b013_approval_immutable_row();
CREATE TRIGGER b088_immutable_truncate BEFORE TRUNCATE ON app.b088_visit_events
 FOR EACH STATEMENT EXECUTE FUNCTION app.b013_approval_immutable_row();
CREATE TRIGGER b088_immutable_row BEFORE UPDATE OR DELETE ON app.b088_time_responses
 FOR EACH ROW EXECUTE FUNCTION app.b013_approval_immutable_row();
CREATE TRIGGER b088_immutable_truncate BEFORE TRUNCATE ON app.b088_time_responses
 FOR EACH STATEMENT EXECUTE FUNCTION app.b013_approval_immutable_row();

INSERT INTO public.platform_settings (key, value)
VALUES ('tenant_visit', '{"enabled":false,"allowed_org_ids":[]}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- The tenant_visit item flag AND effective brand_v3 for the organization (internal). Missing or malformed is OFF.
CREATE FUNCTION app.b088_enabled(p_org uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT o.feature_flags->'tenant_visit'='true'::jsonb
  AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
  AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)
  AND o.feature_flags->'brand_v3'='true'::jsonb
  AND (coalesce(p_env_v2,false) OR o.feature_flags->'brand_v2'='true'::jsonb)
  FROM public.organizations o JOIN public.platform_settings f ON f.key='tenant_visit'
  WHERE o.id=p_org),false)
$$;
REVOKE ALL ON FUNCTION app.b088_enabled(uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

-- Tenant admission (internal), as src/server/handover.ts authorize: the env/live tuple (app.b028_repair_actor), a live
-- session of auth.uid(), a primary / co_tenant party on the lease with a live tenant contact, a non-draft lease of the
-- org. With p_lock: session FOR SHARE, then party and contact FOR SHARE OF lp, c, then the lease FOR SHARE.
-- Returns the caller's contact id; anything else raises 42501 without detail.
CREATE FUNCTION app.b088_tenant_actor(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_lock boolean)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=auth.uid(); contact uuid;
BEGIN
 IF uid IS NULL OR p_org IS NULL OR p_session IS NULL OR p_lease IS NULL OR p_env IS NULL OR p_env NOT IN ('live','sandbox')
  OR NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id=p_live AND live.environment='live' AND live.live_org_id IS NULL
  WHERE o.id=p_org AND o.environment::text=p_env AND
   ((p_env='live' AND o.id=p_live AND o.live_org_id IS NULL)
    OR (p_env='sandbox' AND o.live_org_id=p_live))
 ) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_lock THEN
  PERFORM 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=uid AND s.revoked_at IS NULL
   AND s.expires_at>clock_timestamp() FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  SELECT c.id INTO contact FROM public.lease_parties lp
   JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND lp.role::text IN ('primary','co_tenant')
    AND c.user_id=uid AND c.is_tenant AND c.archived_at IS NULL
   ORDER BY c.id LIMIT 1 FOR SHARE OF lp, c;
  IF contact IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  PERFORM 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease AND l.status::text<>'draft' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 ELSE
  PERFORM 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=uid AND s.revoked_at IS NULL
   AND s.expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  SELECT c.id INTO contact FROM public.lease_parties lp
   JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND lp.role::text IN ('primary','co_tenant')
    AND c.user_id=uid AND c.is_tenant AND c.archived_at IS NULL
   ORDER BY c.id LIMIT 1;
  IF contact IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  PERFORM 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease AND l.status::text<>'draft';
  IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 END IF;
 RETURN contact;
END $$;
REVOKE ALL ON FUNCTION app.b088_tenant_actor(uuid,uuid,text,uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

-- The tenant's current slot preference (internal): the latest, by (occurred_at, id), of the visit rows and every
-- change_requested row on the ticket. Empty only with no visit row and no change_requested row.
CREATE FUNCTION app.b088_current_slots(p_org uuid,p_ticket uuid) RETURNS text[]
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT x.slots FROM (
   SELECT e.slots,e.occurred_at,e.id FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
   UNION ALL
   SELECT r.slots,r.occurred_at,r.id FROM app.b088_time_responses r
    WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.response='change_requested'
  ) x ORDER BY x.occurred_at DESC, x.id DESC LIMIT 1),'{}'::text[])
$$;
REVOKE ALL ON FUNCTION app.b088_current_slots(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The one time-state rule (internal). P = the latest vendor_proposed row of the ticket's current B-013 version.
-- P is void (none) when it has no start, a later vendor_rejected exists, a later authorisation_withdrawn visit row
-- exists, or a later company_confirmed row fixes a different time. A same-time company_confirmed changes nothing.
-- Then: current choice 授權進入 → informed; otherwise the tenant's latest answer to P: none → question,
-- accepted → agreed, change_requested → waiting. Agreement exists only through the tenant's own 「可以」.
CREATE FUNCTION app.b088_time_state(p_org uuid,p_ticket uuid,
 OUT state text,OUT appointment_id uuid,OUT version_id uuid,OUT start_at timestamptz,OUT end_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v uuid; p app.b013_repair_appointments; withdrawn timestamptz; choice text; answer text;
BEGIN
 state:='none';
 v:=app.b104_current_repair_version(p_org,p_ticket);
 IF v IS NULL THEN RETURN; END IF;
 SELECT a.* INTO p FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=v AND a.event_kind='vendor_proposed'
  ORDER BY a.occurred_at DESC, a.id DESC LIMIT 1;
 IF p.id IS NULL OR p.proposed_start IS NULL THEN RETURN; END IF;
 IF EXISTS (SELECT 1 FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=v AND (a.occurred_at,a.id)>(p.occurred_at,p.id)
   AND (a.event_kind='vendor_rejected' OR (a.event_kind='company_confirmed'
    AND (a.confirmed_start IS DISTINCT FROM p.proposed_start OR a.confirmed_end IS DISTINCT FROM p.proposed_end))))
 THEN RETURN; END IF;
 SELECT max(e.occurred_at) INTO withdrawn FROM app.b088_visit_events e
  WHERE e.org_id=p_org AND e.ticket_id=p_ticket AND e.reason='authorisation_withdrawn';
 IF withdrawn IS NOT NULL AND withdrawn>=p.occurred_at THEN RETURN; END IF;
 SELECT e.choice INTO choice FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
 appointment_id:=p.id; version_id:=v; start_at:=p.proposed_start; end_at:=p.proposed_end;
 IF choice='authorised_entry' THEN state:='informed'; RETURN; END IF;
 SELECT r.response INTO answer FROM app.b088_time_responses r
  WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.appointment_id=p.id ORDER BY r.occurred_at DESC, r.id DESC LIMIT 1;
 state:=CASE answer WHEN 'accepted' THEN 'agreed' WHEN 'change_requested' THEN 'waiting' ELSE 'question' END;
END $$;
REVOKE ALL ON FUNCTION app.b088_time_state(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Writer: the initial choice (reason reported, in the tenant's own ticket-insert transaction) or the withdrawal of
-- 授權進入 (reason authorisation_withdrawn: home with any non-empty subset of the three kinds).
-- Lock order: session, party + contact, lease (FOR SHARE), then the ticket FOR UPDATE; every state check runs after
-- the ticket lock, including a session-expiry re-check. Replay: same (actor, request) and payload → recorded.
CREATE FUNCTION app.b088_record_visit(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_request uuid,p_reason text,p_choice text,p_slots text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=auth.uid(); lease uuid; contact uuid; t public.maintenance_tickets; prior app.b088_visit_events;
 current_choice text;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN '{"status":"rejected_disabled"}'::jsonb; END IF;
 IF p_ticket IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT x.lease_id INTO lease FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF lease IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 contact:=app.b088_tenant_actor(p_org,p_live,p_env,p_session,lease,true);
 SELECT x.* INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket FOR UPDATE;
 IF t.id IS NULL OR t.lease_id IS DISTINCT FROM lease THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=uid AND s.revoked_at IS NULL
  AND s.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NULL OR p_reason IS NULL OR p_choice IS NULL OR NOT app.b088_slots_ok(p_slots) THEN
  RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 SELECT e.* INTO prior FROM app.b088_visit_events e WHERE e.actor_user_id=uid AND e.request_id=p_request;
 IF prior.id IS NOT NULL THEN
  IF prior.org_id=p_org AND prior.ticket_id=p_ticket AND prior.reason=p_reason AND prior.choice=p_choice AND prior.slots=p_slots
  THEN RETURN '{"status":"recorded","replayed":true}'::jsonb; END IF;
  RETURN '{"status":"rejected_invalid"}'::jsonb;
 END IF;
 SELECT e.choice INTO current_choice FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
 IF p_reason='reported' THEN
  IF p_choice NOT IN ('home','authorised_entry') OR (p_choice='home' AND cardinality(p_slots)=0) THEN
   RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
  IF t.status::text<>'open' OR t.reported_by_user IS DISTINCT FROM uid OR current_choice IS NOT NULL THEN
   RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 ELSIF p_reason='authorisation_withdrawn' THEN
  IF p_choice<>'home' OR cardinality(p_slots)=0 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
  IF t.status::text IN ('resolved','closed','cancelled') OR current_choice IS DISTINCT FROM 'authorised_entry' THEN
   RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 ELSE
  RETURN '{"status":"rejected_invalid"}'::jsonb;
 END IF;
 INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
 VALUES (p_org,p_ticket,lease,p_choice,p_slots,p_reason,uid,contact,p_request);
 RETURN '{"status":"recorded","replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b088_record_visit(uuid,uuid,text,uuid,boolean,uuid,uuid,text,text,text[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_record_visit(uuid,uuid,text,uuid,boolean,uuid,uuid,text,text,text[]) TO service_role;

-- Writer: the tenant's 「可以」 (accepted, no slots; only on a question) or 「換個時間」 (change_requested, any non-empty
-- set of the three kinds; on a question or an agreed time) for the proposal the time state names. Same admission and
-- lock order as app.b088_record_visit; refused on resolved / closed / cancelled repairs and under 授權進入.
-- Never writes b013_repair_appointments (no company_confirmed) or maintenance_tickets.
CREATE FUNCTION app.b088_respond_time(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_request uuid,p_appointment uuid,p_response text,p_slots text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=auth.uid(); lease uuid; contact uuid; t public.maintenance_tickets; prior app.b088_time_responses;
 current_choice text; st record;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN '{"status":"rejected_disabled"}'::jsonb; END IF;
 IF p_ticket IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT x.lease_id INTO lease FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF lease IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 contact:=app.b088_tenant_actor(p_org,p_live,p_env,p_session,lease,true);
 SELECT x.* INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket FOR UPDATE;
 IF t.id IS NULL OR t.lease_id IS DISTINCT FROM lease THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=uid AND s.revoked_at IS NULL
  AND s.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NULL OR p_appointment IS NULL OR NOT app.b088_slots_ok(p_slots)
  OR NOT ((p_response='accepted' AND cardinality(p_slots)=0) OR (p_response='change_requested' AND cardinality(p_slots)>=1))
 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 SELECT r.* INTO prior FROM app.b088_time_responses r WHERE r.actor_user_id=uid AND r.request_id=p_request;
 IF prior.id IS NOT NULL THEN
  IF prior.org_id=p_org AND prior.ticket_id=p_ticket AND prior.appointment_id=p_appointment AND prior.response=p_response
   AND prior.slots=p_slots THEN RETURN '{"status":"recorded","replayed":true}'::jsonb; END IF;
  RETURN '{"status":"rejected_invalid"}'::jsonb;
 END IF;
 IF t.status::text IN ('resolved','closed','cancelled') THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 SELECT e.choice INTO current_choice FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
 IF current_choice='authorised_entry' THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 SELECT * INTO st FROM app.b088_time_state(p_org,p_ticket);
 IF st.appointment_id IS DISTINCT FROM p_appointment
  OR (p_response='accepted' AND st.state<>'question')
  OR (p_response='change_requested' AND st.state NOT IN ('question','agreed'))
 THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
 INSERT INTO app.b088_time_responses(org_id,ticket_id,version_id,appointment_id,response,slots,actor_user_id,actor_contact_id,request_id)
 VALUES (p_org,p_ticket,st.version_id,p_appointment,p_response,p_slots,uid,contact,p_request);
 RETURN '{"status":"recorded","replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b088_respond_time(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,text[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_respond_time(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,text[]) TO service_role;

-- Reader: up to 20 of the lease's tickets; ids not on the lease are silently omitted. Times and states only: never the
-- vendor, the job, other actors, costs, estimates or response_reason. Flag OFF → NULL.
CREATE FUNCTION app.b088_tenant_visits(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_lease uuid,p_tickets uuid[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE result jsonb;
BEGIN
 IF NOT app.b088_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 IF p_tickets IS NULL OR cardinality(p_tickets)>20 THEN RAISE EXCEPTION 'invalid tickets' USING ERRCODE='22023'; END IF;
 PERFORM app.b088_tenant_actor(p_org,p_live,p_env,p_session,p_lease,false);
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'ticket_id',t.id,
   'choice',v.choice,
   'slots',to_jsonb(v.slots),
   'chosen_at',v.occurred_at,
   'current_slots',to_jsonb(app.b088_current_slots(p_org,t.id)),
   'state',s.state,
   'appointment_id',CASE WHEN s.state IN ('question','agreed') THEN s.appointment_id END,
   'start',CASE WHEN s.state IN ('question','informed','agreed') THEN s.start_at END,
   'end',CASE WHEN s.state IN ('question','informed','agreed') THEN s.end_at END,
   'timezone',pr.timezone) ORDER BY t.id),'[]'::jsonb) INTO result
 FROM public.maintenance_tickets t
 JOIN public.properties pr ON pr.org_id=t.org_id AND pr.id=t.property_id
 LEFT JOIN LATERAL (SELECT e.choice,e.slots,e.occurred_at FROM app.b088_visit_events e
   WHERE e.org_id=t.org_id AND e.ticket_id=t.id ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) v ON true
 CROSS JOIN LATERAL app.b088_time_state(t.org_id,t.id) s
 WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.id=ANY(p_tickets);
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.b088_tenant_visits(uuid,uuid,text,uuid,boolean,uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_tenant_visits(uuid,uuid,text,uuid,boolean,uuid,uuid[]) TO service_role;

COMMIT;
