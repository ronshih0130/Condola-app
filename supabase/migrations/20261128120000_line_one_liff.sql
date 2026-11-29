-- PLT-34-AC4; ONE-LIFF-DESIGN-r1. Apply after the separately merging B-071 20261128110000.
-- No flag writes, backfill, principal merge or change to portal admission.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
ALTER TABLE public.line_channels ADD COLUMN liff_id text,
 ADD CONSTRAINT line_channels_unified_liff_ck CHECK(liff_id IS NULL OR liff_id ~ '^[0-9]{6,20}-[A-Za-z0-9_-]{1,64}$');
CREATE UNIQUE INDEX line_channels_unified_liff_uniq ON public.line_channels(liff_id) WHERE liff_id IS NOT NULL;
ALTER TABLE app.b033_line_flows
 ADD COLUMN entry_unified boolean NOT NULL DEFAULT false,
 ADD COLUMN entry_show_switch boolean NOT NULL DEFAULT false,
 ADD COLUMN entry_identity_id uuid REFERENCES app.b033_line_identities(id);

CREATE OR REPLACE FUNCTION app.b033_liff_config_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,app AS $$
BEGIN
 IF current_user IN ('anon','authenticated','service_role') AND
  ((TG_OP='INSERT' AND (NEW.liff_id IS NOT NULL OR NEW.liff_id_tenant IS NOT NULL OR NEW.liff_id_vendor IS NOT NULL OR NEW.liff_id_owner IS NOT NULL))
   OR (TG_OP='UPDATE' AND ROW(NEW.liff_id,NEW.liff_id_tenant,NEW.liff_id_vendor,NEW.liff_id_owner)
     IS DISTINCT FROM ROW(OLD.liff_id,OLD.liff_id_tenant,OLD.liff_id_vendor,OLD.liff_id_owner))) THEN
  RAISE EXCEPTION 'LIFF configuration requires gateway' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END $$;
CREATE FUNCTION app.b033_liff_configure_unified(p_channel uuid,p_liff_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='3s' SET statement_timeout='8s' AS $$
BEGIN
 IF p_liff_id IS NULL OR p_liff_id !~ '^[0-9]{6,20}-[A-Za-z0-9_-]{1,64}$' THEN
  RAISE EXCEPTION 'invalid_request' USING ERRCODE='P0033'; END IF;
 UPDATE public.line_channels SET liff_id=p_liff_id
 WHERE id=p_channel AND (nullif(current_setting('app.active_org_id',true),'') IS NULL
  OR org_id::text=current_setting('app.active_org_id',true));
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
END $$;

-- Flags only: this function must never read identity/channel/business tables or mutate anything.
CREATE FUNCTION app.b033_unified_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE v_setting jsonb; v_org jsonb;
BEGIN
 SELECT ps.value INTO v_setting FROM public.platform_settings ps WHERE ps.key='line_unified_entry';
 IF v_setting->'enabled' IS DISTINCT FROM 'true'::jsonb
  OR jsonb_typeof(v_setting->'allowed_org_ids') IS DISTINCT FROM 'array'
  OR NOT (v_setting->'allowed_org_ids' @> jsonb_build_array(p_org::text))
  OR jsonb_typeof(v_setting->'expires_at') IS DISTINCT FROM 'string'
  OR (v_setting->>'expires_at') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$' THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(v_setting->'allowed_org_ids') item
  WHERE jsonb_typeof(item)<>'string' OR (item #>> '{}') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') THEN RETURN false; END IF;
 IF (v_setting->>'expires_at')::timestamptz<=clock_timestamp()
  OR clock_timestamp()>='2027-01-01T08:00:00Z'::timestamptz THEN RETURN false; END IF;
 SELECT o.feature_flags INTO v_org FROM public.organizations o WHERE o.id=p_org;
 RETURN coalesce(v_org->'line_unified_entry'='true'::jsonb,false);
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN false;
END $$;
CREATE FUNCTION app.b033_liff_entry_config(p_org uuid,p_persona text)
RETURNS TABLE(channel_id uuid,liff_id text,mode text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='3s' SET statement_timeout='8s' AS $$
 SELECT ch.id,CASE WHEN app.b033_unified_enabled(p_org) THEN ch.liff_id
  ELSE CASE p_persona WHEN 'tenant' THEN ch.liff_id_tenant WHEN 'owner' THEN ch.liff_id_owner WHEN 'vendor' THEN ch.liff_id_vendor END END,
  CASE WHEN app.b033_unified_enabled(p_org) THEN 'unified' ELSE 'legacy' END
 FROM public.line_channels ch WHERE app.b033_portal_enabled(p_org,p_persona)
  AND ch.id=app.b033_selected_channel(p_org) AND ch.is_active AND ch.tenant_config_verified_at IS NOT NULL
$$;

CREATE TABLE app.b033_liff_preferences (
 identity_id uuid PRIMARY KEY REFERENCES app.b033_line_identities(id) ON DELETE CASCADE,
 org_id uuid NOT NULL REFERENCES public.organizations(id),
 persona text NOT NULL CHECK(persona IN ('tenant','owner','vendor')),
 show_switch boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE app.b033_liff_preferences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b033_liff_preferences FROM PUBLIC,anon,authenticated,service_role;
-- No client policy or table grant: all reads/writes use the service-only gateways below.
CREATE FUNCTION app.b033_liff_bound(p_channel uuid,p_hash text)
RETURNS TABLE(identity_id uuid,user_id uuid,org_id uuid,persona text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='3s' SET statement_timeout='8s' AS $$
 SELECT DISTINCT i.id,i.user_id,al.org_id,al.persona
 FROM app.b033_line_identities i JOIN public.line_account_links al ON al.login_identity_id=i.id AND al.line_channel_id=i.line_channel_id
 WHERE i.line_channel_id=p_channel AND i.provider_user_hash=p_hash AND i.status='linked' AND i.unlinked_at IS NULL
  AND al.status='linked' AND al.unlinked_at IS NULL AND al.identity_verified_at IS NOT NULL
  AND app.b033_contact_user(al.org_id,al.contact_id,al.persona)=i.user_id
  AND app.b033_selected_channel(al.org_id)=p_channel
  AND app.b033_unified_enabled(al.org_id) AND app.b033_portal_enabled(al.org_id,al.persona)
$$;
CREATE FUNCTION app.b033_liff_preference(p_channel uuid,p_hash text)
RETURNS TABLE(org_id uuid,persona text,show_switch boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='3s' SET statement_timeout='8s' AS $$
 SELECT pref.org_id,pref.persona,pref.show_switch FROM app.b033_liff_preferences pref
 JOIN app.b033_liff_bound(p_channel,p_hash) ctx ON ctx.identity_id=pref.identity_id
  AND ctx.org_id=pref.org_id AND ctx.persona=pref.persona
$$;
-- Called only after an ordinary B-033 admission. Rechecks identity/link/portal and the real session.
CREATE FUNCTION app.b033_liff_remember(p_session_hash text,p_flow uuid,p_identity uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='3s' SET statement_timeout='8s' AS $$
DECLARE v_flow app.b033_line_flows%ROWTYPE; v_session public.auth_sessions%ROWTYPE;
BEGIN
 SELECT f.* INTO v_flow FROM app.b033_line_flows f WHERE f.id=p_flow AND f.entry_unified AND f.kind<>'esign_identity';
 IF NOT FOUND OR v_flow.verified_hash IS NULL OR v_flow.expires_at<=clock_timestamp() THEN
  RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 SELECT s.* INTO v_session FROM public.auth_sessions s WHERE s.token_hash=p_session_hash
  AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp();
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM app.b033_liff_bound(v_flow.line_channel_id,v_flow.verified_hash) ctx
  WHERE ctx.identity_id=p_identity AND ctx.user_id=v_session.user_id AND ctx.org_id=v_flow.org_id AND ctx.persona=v_flow.persona)
  OR (v_flow.entry_identity_id IS NOT NULL AND v_flow.entry_identity_id<>p_identity) THEN
  RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 INSERT INTO app.b033_liff_preferences(identity_id,org_id,persona,show_switch)
 VALUES(p_identity,v_flow.org_id,v_flow.persona,v_flow.entry_show_switch)
 ON CONFLICT(identity_id) DO UPDATE SET org_id=excluded.org_id,persona=excluded.persona,
  show_switch=excluded.show_switch,updated_at=clock_timestamp();
 INSERT INTO app.b033_line_sessions(session_id,identity_id,flow_id) VALUES(v_session.id,p_identity,p_flow)
 ON CONFLICT(session_id) DO UPDATE SET identity_id=excluded.identity_id,flow_id=excluded.flow_id;
END $$;
CREATE FUNCTION app.b033_liff_dismiss(p_session_hash text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='3s' SET statement_timeout='8s' AS $$
 UPDATE app.b033_liff_preferences pref SET show_switch=false
 FROM public.auth_sessions s JOIN app.b033_line_sessions ls ON ls.session_id=s.id
 JOIN app.b033_line_identities i ON i.id=ls.identity_id AND i.user_id=s.user_id
 WHERE s.token_hash=p_session_hash AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
  AND pref.identity_id=i.id AND EXISTS(SELECT 1 FROM app.b033_liff_bound(i.line_channel_id,i.provider_user_hash) ctx
   WHERE ctx.org_id=pref.org_id AND ctx.persona=pref.persona)
$$;

-- Preserve main exactly: unified link selection happens in linePushEntryOn after prepare.
-- The legacy ID must survive a rollout change between prepare and URL construction.
-- Latest merged body: 20261107090000_b037_line_rent_pushes.sql.
CREATE OR REPLACE FUNCTION app.b037_prepare(p_org uuid,p_claim uuid,p_instant timestamptz)
RETURNS TABLE(state text,reason text,notification_id uuid,channel_id uuid,link_id uuid,recipient_contact_id uuid,
 kind text,locale text,company text,amount_minor bigint,currency text,due_date text,liff_id text,line_reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE c app.b037_rent_push_claims%ROWTYPE; e app.b010_source_events%ROWTYPE; v_reason text; v_channel uuid;
 v_reserved boolean; v_link uuid; v_friend boolean; v_opt boolean; v_line text; v_done text; v_owner uuid; v_email uuid;
BEGIN
 IF app.b037_enabled(p_org) IS NOT TRUE THEN
  RETURN QUERY SELECT 'disabled'::text,NULL::text,NULL::uuid,NULL::uuid,NULL::uuid,NULL::uuid,NULL::text,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
 SELECT * INTO c FROM app.b037_rent_push_claims x WHERE x.claim_id=p_claim AND x.org_id=p_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'Claim unavailable' USING ERRCODE='42501'; END IF;
 SELECT * INTO e FROM app.b010_source_events s WHERE s.id=c.event_id AND s.org_id=p_org;
 PERFORM 1 FROM public.leases l WHERE l.id=e.lease_id AND l.org_id=p_org FOR SHARE;
 IF e.invoice_id IS NOT NULL THEN PERFORM 1 FROM public.invoices i WHERE i.id=e.invoice_id AND i.org_id=p_org FOR UPDATE; END IF;
 IF e.payment_id IS NOT NULL THEN PERFORM 1 FROM public.payments p WHERE p.id=e.payment_id AND p.org_id=p_org FOR SHARE; END IF;
 SELECT * INTO c FROM app.b037_rent_push_claims x WHERE x.claim_id=p_claim AND x.org_id=p_org FOR UPDATE;
 IF c.state<>'claimed' THEN
  RETURN QUERY SELECT c.state,c.reason,c.notification_id,NULL::uuid,NULL::uuid,c.recipient_contact_id,c.kind,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
 -- Lock order claim -> reservation: b033_push_expire (reservation FOR UPDATE SKIP LOCKED) then
 -- cannot read this claim as 'claimed' and queue a possible-duplicate Email while it is being suppressed.
 PERFORM 1 FROM app.b033_push_reservations r WHERE r.claim_id=p_claim FOR UPDATE;
 -- A crash after a B-033 settle/fallback commit but before mark: report the real outcome first.
 v_done:=app.b037_resolve(p_claim);
 IF v_done IS NOT NULL THEN
  SELECT * INTO c FROM app.b037_rent_push_claims x WHERE x.claim_id=p_claim;
  RETURN QUERY SELECT c.state,c.reason,c.notification_id,NULL::uuid,NULL::uuid,c.recipient_contact_id,c.kind,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
 v_reserved:=EXISTS(SELECT 1 FROM app.b033_push_reservations r WHERE r.claim_id=p_claim);
 v_reason:=app.b037_event_reason(p_org,c.event_id,p_instant);
 IF v_reason='eligible' THEN v_reason:=app.b037_recipient_reason(p_org,c.event_id,c.recipient_contact_id); END IF;
 -- A retry is a dispatch: an inapplicable occurrence is suppressed even when it holds a
 -- reservation. The uncertain reservation is kept (never settled or released) and no
 -- possible-duplicate Email is sent; an actively dispatching owner is left to expiry.
 IF v_reason<>'eligible' THEN
  UPDATE app.b037_rent_push_claims x SET state='suppressed',reason=v_reason,updated_at=clock_timestamp() WHERE x.claim_id=p_claim;
  UPDATE public.notifications n SET status='cancelled' WHERE n.org_id=p_org AND n.id=c.notification_id AND n.status='queued';
  IF v_reserved THEN
   UPDATE app.b033_push_reservations r SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now()
    WHERE r.claim_id=p_claim AND r.status='unknown';
   UPDATE public.deliveries d SET status='failed',error='line_unknown_suppressed'
    WHERE d.b033_claim_id=p_claim AND d.channel='line' AND d.status='queued';
  END IF;
  RETURN QUERY SELECT 'suppressed'::text,v_reason,c.notification_id,NULL::uuid,NULL::uuid,c.recipient_contact_id,c.kind,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
 v_channel:=app.b033_selected_channel(p_org);
 IF v_channel IS NULL AND v_reserved THEN
  -- Keep the original reservation's channel; B-033 then refuses it and falls back through the gateway.
  SELECT r.line_channel_id INTO v_channel FROM app.b033_push_reservations r WHERE r.claim_id=p_claim;
 END IF;
 IF v_channel IS NULL THEN
  -- No usable OA: terminal line_unavailable. A B-010-owned recipient keeps its existing Email claim;
  -- otherwise exactly one deduplicated B-028 Email fallback is queued (no channel row exists to pin).
  v_owner:=app.b037_email_owner(p_claim);
  v_email:=coalesce(v_owner,app.b028_delivery_enqueue(p_org,'line_notification',c.notification_id,'contact:'||c.recipient_contact_id::text,'email'));
  INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
  VALUES(p_org,c.notification_id,c.recipient_contact_id,'line','line_captured','skipped','line_unavailable',false,p_claim)
  ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
  IF v_owner IS NULL THEN
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(p_org,c.notification_id,c.recipient_contact_id,'email','b028_email','queued','line_unavailable',false,v_email)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
  END IF;
  UPDATE app.b037_rent_push_claims x SET state='fallback',reason='line_unavailable',email_claim_id=v_email,
   email_owner=CASE WHEN v_owner IS NULL THEN 'line_fallback' ELSE 'b010_claim' END,updated_at=clock_timestamp()
   WHERE x.claim_id=p_claim;
  RETURN QUERY SELECT 'fallback'::text,'line_unavailable'::text,c.notification_id,NULL::uuid,NULL::uuid,c.recipient_contact_id,c.kind,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
 UPDATE app.b037_rent_push_claims x SET attempted_at=clock_timestamp() WHERE x.claim_id=p_claim;
 SELECT l.id,(l.is_friend AND i.friend_state),l.notification_opt_in INTO v_link,v_friend,v_opt
  FROM public.line_account_links l JOIN app.b033_line_identities i ON i.id=l.login_identity_id AND i.line_channel_id=l.line_channel_id
  WHERE l.org_id=p_org AND l.contact_id=c.recipient_contact_id AND l.line_channel_id=v_channel
   AND l.status='linked' AND l.unlinked_at IS NULL AND l.identity_verified_at IS NOT NULL
   AND i.status='linked' AND i.unlinked_at IS NULL
  ORDER BY l.linked_at DESC NULLS LAST,l.id LIMIT 1;
 v_line:=CASE WHEN v_reserved THEN NULL WHEN v_link IS NULL THEN 'line_unlinked'
  WHEN v_friend IS NOT TRUE THEN 'line_unfollowed' WHEN v_opt IS NOT TRUE THEN 'line_opt_out' END;
 RETURN QUERY SELECT 'eligible'::text,NULL::text,c.notification_id,v_channel,v_link,c.recipient_contact_id,c.kind,n.locale,o.name::text,
  CASE WHEN e.invoice_id IS NULL THEN p.amount_minor ELSE iv.balance_minor END::bigint,
  coalesce(iv.currency,p.currency)::text,iv.due_date::text,ch.liff_id_tenant,v_line
  FROM public.notifications n JOIN public.organizations o ON o.id=n.org_id
  LEFT JOIN public.invoices iv ON iv.id=e.invoice_id AND iv.org_id=n.org_id
  LEFT JOIN public.payments p ON p.id=e.payment_id AND p.org_id=n.org_id
  LEFT JOIN public.line_channels ch ON ch.id=v_channel
  WHERE n.org_id=p_org AND n.id=c.notification_id;
END $$;

-- Preserve main exactly; keep the legacy ID for the bounded push-only entry resolver.
-- Latest merged body: 20261107100000_b038_line_repair_pushes.sql.
CREATE OR REPLACE FUNCTION app.b038_repair_context(p_org uuid, p_notification uuid, p_token text)
RETURNS TABLE(authority text, channel_id uuid, liff_id text, locale text, kind text,
 ticket_number int, status_to text, version_no bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE r app.b038_repair_pushes%ROWTYPE; v_channel uuid; v_ok boolean;
BEGIN
 r:=app.b038_claimed(p_org,p_notification,p_token);
 IF app.b038_repair_enabled(p_org) IS NOT TRUE THEN
  RETURN QUERY SELECT 'disabled'::text,NULL::uuid,NULL::text,NULL::text,r.source_kind,NULL::int,NULL::text,NULL::bigint; RETURN;
 END IF;
 v_channel:=app.b033_selected_channel(p_org);
 v_ok:=CASE r.persona WHEN 'tenant' THEN app.b038_tenant_authorized(p_org,r.ticket_id,r.recipient_contact_id)
  ELSE app.b038_owner_authorized(p_org,r.version_id,r.recipient_contact_id) END;
 IF v_ok IS NOT TRUE THEN
  RETURN QUERY SELECT 'revoked'::text,v_channel,NULL::text,NULL::text,r.source_kind,NULL::int,NULL::text,NULL::bigint; RETURN;
 END IF;
 IF r.source_kind IN ('approval_requested','approval_reminder_24h') AND app.b038_approval_current(p_org,r.version_id) IS NOT TRUE THEN
  RETURN QUERY SELECT 'superseded'::text,v_channel,NULL::text,NULL::text,r.source_kind,NULL::int,NULL::text,NULL::bigint; RETURN;
 END IF;
 RETURN QUERY SELECT 'ok'::text, v_channel,
  (SELECT CASE r.persona WHEN 'tenant' THEN ch.liff_id_tenant ELSE ch.liff_id_owner END FROM public.line_channels ch WHERE ch.id=v_channel),
  n.locale, r.source_kind, t.ticket_number,
  (SELECT tc.status_to::text FROM public.ticket_comments tc WHERE r.source_kind='ticket_status' AND tc.org_id=p_org AND tc.id=r.source_id),
  (SELECT v.version_no FROM app.b013_estimate_versions v WHERE v.org_id=p_org AND v.id=r.version_id)
 FROM public.notifications n JOIN public.maintenance_tickets t ON t.org_id=n.org_id AND t.id=r.ticket_id
 WHERE n.org_id=p_org AND n.id=r.notification_id;
END $$;

-- Latest merged body: 20261124160000_b120_handoff_notifications.sql; only LIFF ID/mode projection changes.
CREATE OR REPLACE FUNCTION app.b120_deliverable(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE r app.b120_handoff_recipients;e app.b120_handoff_events;s record;
 locale text;email text;company text;required text[]:='{}';channel uuid;
BEGIN
 IF NOT app.b120_authorized(p_org,p_recipient,p_env_v2) THEN RETURN false; END IF;
 IF NOT EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.recipient_id=p_recipient
  AND d.status IN ('pending','email','sent')) THEN RETURN false; END IF;
 SELECT * INTO r FROM app.b120_handoff_recipients WHERE org_id=p_org AND id=p_recipient;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=r.event_id;
 SELECT name INTO company FROM public.organizations WHERE id=p_org;
 IF r.persona='staff' THEN
  SELECT coalesce(p.locale,'zh-TW'),coalesce(nullif(u.email,''),nullif(p.email,'')) INTO locale,email
   FROM auth.users u LEFT JOIN public.profiles p ON p.id=u.id WHERE u.id=r.principal_id;
 ELSE
  SELECT coalesce(c.locale,'zh-TW'),nullif(c.email,'') INTO locale,email FROM public.contacts c WHERE c.org_id=p_org AND c.id=r.contact_id;
 END IF;
 IF locale IS DISTINCT FROM 'zh-TW' THEN RETURN false; END IF;
 IF e.kind='payment_confirmed' THEN
  SELECT p.amount_minor,p.currency,min(i.period_start) AS period_start,
   count(DISTINCT to_char(i.period_start,'YYYY-MM')) AS months INTO s
   FROM public.payments p JOIN public.payment_allocations a ON a.org_id=p.org_id AND a.payment_id=p.id
   JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
   WHERE p.org_id=p_org AND p.id=e.source_id AND a.amount_minor>0 GROUP BY p.id,p.amount_minor,p.currency;
  IF NOT FOUND OR s.currency<>'TWD' OR s.period_start IS NULL OR s.months<>1
   OR s.amount_minor::text !~ '^[0-9]{1,20}$' THEN RETURN false; END IF;
  required:=ARRAY[company];
 ELSIF e.kind='handover_published' THEN
  SELECT h.phase INTO s FROM app.handover_versions v JOIN app.handover_records h ON h.org_id=v.org_id AND h.id=v.record_id WHERE v.org_id=p_org AND v.id=e.source_id;
  IF NOT FOUND OR s.phase NOT IN ('move_in','move_out') THEN RETURN false; END IF;
  required:=ARRAY[company,s.phase];
 ELSIF e.kind='repair_approval_requested' THEN
  SELECT v.amount_minor,v.currency,p.name AS property,t.title INTO s FROM app.b013_estimate_versions v
   JOIN public.properties p ON p.org_id=v.org_id AND p.id=v.property_id
   JOIN public.maintenance_tickets t ON t.org_id=v.org_id AND t.id=v.ticket_id WHERE v.org_id=p_org AND v.id=e.source_id;
  IF NOT FOUND OR s.currency<>'TWD' OR s.amount_minor::text !~ '^[0-9]{1,20}$' THEN RETURN false; END IF;
  required:=ARRAY[s.property,s.title];
 ELSIF e.kind IN ('dispatch_assigned','vendor_time_confirmed') THEN
  SELECT secret.token,p.address_display,p.timezone INTO s FROM public.repair_vendor_jobs j
   JOIN public.repair_vendor_secrets secret ON secret.job_id=j.id
   JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
   WHERE j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.vendor_contact_id=r.contact_id AND j.active AND j.revoked_at IS NULL
    AND j.expires_at>clock_timestamp() AND j.scope='case_collaboration' AND j.sharing_approved_at IS NOT NULL
    AND t.assigned_vendor_contact_id=r.contact_id AND t.status NOT IN ('closed','cancelled')
    AND ((e.kind='dispatch_assigned' AND j.id=e.source_id) OR (e.kind='vendor_time_confirmed' AND EXISTS(
     SELECT 1 FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
     WHERE tr.org_id=p_org AND tr.id=e.source_id AND tr.response='accepted' AND a.repair_vendor_job_id=j.id)));
  IF NOT FOUND OR nullif(s.token,'') IS NULL OR s.token ~ '[\\#[:cntrl:]]' THEN RETURN false; END IF;
  IF e.kind='dispatch_assigned' THEN required:=ARRAY[company];
  ELSE
   SELECT ARRAY[to_char(a.proposed_start AT TIME ZONE s.timezone,'YYYY-MM-DD'),
    to_char(a.proposed_start AT TIME ZONE s.timezone,'HH24:MI'),s.address_display] INTO required
    FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
    WHERE tr.org_id=p_org AND tr.id=e.source_id;
  END IF;
 ELSIF e.kind='tenant_joined' THEN
  IF e.source_table='invitations' THEN
   SELECT c.display_name AS name,c.id INTO s FROM public.invitations i JOIN public.contacts c ON c.org_id=i.org_id AND c.id=i.contact_id WHERE i.org_id=p_org AND i.id=e.source_id;
  ELSE
   SELECT coalesce(c.display_name,b.entered_name,b.display_name) AS name,c.id INTO s FROM app.unit_bindings b
    LEFT JOIN public.contacts c ON c.org_id=b.org_id AND c.id=b.contact_id WHERE b.org_id=p_org AND b.id=e.source_id;
  END IF;
  IF NOT FOUND OR s.id IS NULL THEN RETURN false; END IF;
  required:=ARRAY[s.name];
 ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
  IF NOT EXISTS(SELECT 1 FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id AND p.paid_on IS NOT NULL) THEN RETURN false; END IF;
 ELSE RETURN false;
 END IF;
 -- Same required-value/control-character rule as renderB120Copy; no guessed copy.
 IF required IS NULL OR EXISTS(SELECT 1 FROM unnest(required) v WHERE nullif(v,'') IS NULL OR v ~ '[\x01-\x1f]') THEN RETURN false; END IF;
 IF email IS NOT NULL AND app.b028_delivery_enabled(p_org) THEN RETURN true; END IF;
 IF r.persona='staff' OR NOT app.b033_push_enabled(p_org) OR NOT app.b033_portal_enabled(p_org,r.persona)
  OR (e.kind='payment_confirmed' AND NOT app.b120_flag(p_org,'line_rent_push'))
  OR (e.kind IN ('repair_approval_requested','vendor_time_confirmed') AND NOT app.b120_flag(p_org,'line_repair_push'))
  OR (r.persona='vendor' AND NOT app.b120_flag(p_org,'line_dispatch_push')) THEN RETURN false; END IF;
 channel:=app.b033_selected_channel(p_org);
 RETURN EXISTS(SELECT 1 FROM public.line_account_links al JOIN public.line_channels ch ON ch.id=al.line_channel_id
  WHERE al.org_id=p_org AND al.contact_id=r.contact_id AND al.line_channel_id=channel AND al.persona=r.persona
   AND al.status='linked' AND al.unlinked_at IS NULL AND al.is_friend AND al.notification_opt_in
   AND nullif((SELECT cfg.liff_id FROM app.b033_liff_entry_config(p_org,r.persona) cfg),'') IS NOT NULL);
END $$;

-- Latest merged body: 20261124160000_b120_handoff_notifications.sql; only LIFF ID/mode projection changes.
CREATE OR REPLACE FUNCTION app.b120_context(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE r app.b120_handoff_recipients;e app.b120_handoff_events;d app.b120_handoff_deliveries;
 s record;company text;locale text;email text;vars jsonb:='{}';dest text;channel uuid;link uuid;liff text;n uuid;
BEGIN
 IF NOT app.b120_authorized(p_org,p_recipient,p_env_v2) THEN RETURN NULL; END IF;
 IF NOT app.b120_deliverable(p_org,p_recipient,p_env_v2) THEN
  PERFORM app.b120_withhold(p_org,p_recipient,p_env_v2);RETURN NULL;
 END IF;
 SELECT * INTO r FROM app.b120_handoff_recipients WHERE org_id=p_org AND id=p_recipient;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=r.event_id;
 SELECT * INTO d FROM app.b120_handoff_deliveries WHERE org_id=p_org AND recipient_id=p_recipient FOR UPDATE;
 IF NOT FOUND OR d.status NOT IN ('pending','email') THEN RETURN NULL; END IF;
 UPDATE app.b120_handoff_deliveries SET attempted_at=clock_timestamp() WHERE claim_id=d.claim_id;
 SELECT name INTO company FROM public.organizations WHERE id=p_org;
 IF r.persona='staff' THEN
  SELECT coalesce(p.locale,'zh-TW'),coalesce(nullif(u.email,''),nullif(p.email,'')) INTO locale,email
  FROM auth.users u LEFT JOIN public.profiles p ON p.id=u.id WHERE u.id=r.principal_id;
 ELSE
  SELECT coalesce(c.locale,'zh-TW'),nullif(c.email,'') INTO locale,email FROM public.contacts c WHERE c.org_id=p_org AND c.id=r.contact_id;
 END IF;
 IF e.kind='payment_confirmed' THEN
  -- Bill period, not the date the tenant happened to pay. A multi-month allocation
  -- cannot truthfully use this singular-month approved sentence and stays unsent.
  SELECT p.amount_minor,p.currency,min(i.period_start) AS period_start,
   count(DISTINCT to_char(i.period_start,'YYYY-MM')) AS months INTO s
  FROM public.payments p JOIN public.payment_allocations a ON a.org_id=p.org_id AND a.payment_id=p.id
  JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
  WHERE p.org_id=p_org AND p.id=e.source_id AND a.amount_minor>0
  GROUP BY p.id,p.amount_minor,p.currency;
  vars:=jsonb_build_object('month',extract(month FROM s.period_start)::text,'amount_minor',s.amount_minor::text);
  dest:='/t/pay?lease='||e.lease_id||'&payment='||e.source_id||'&month='||to_char(s.period_start,'YYYY-MM');
 ELSIF e.kind='handover_published' THEN
  SELECT h.phase INTO s FROM app.handover_versions v JOIN app.handover_records h ON h.org_id=v.org_id AND h.id=v.record_id WHERE v.org_id=p_org AND v.id=e.source_id;
  vars:=jsonb_build_object('phase',s.phase);
  dest:='/t/handover/'||e.lease_id||'?phase='||s.phase||'&version='||e.source_id;
 ELSIF e.kind='repair_approval_requested' THEN
  SELECT v.amount_minor,v.currency,p.name AS property,t.title,v.property_id INTO s FROM app.b013_estimate_versions v
  JOIN public.properties p ON p.org_id=v.org_id AND p.id=v.property_id
  JOIN public.maintenance_tickets t ON t.org_id=v.org_id AND t.id=v.ticket_id WHERE v.org_id=p_org AND v.id=e.source_id;
  vars:=jsonb_build_object('amount_minor',s.amount_minor::text,'property',s.property,'item',s.title);
  dest:='/o?property='||s.property_id||'&ticket='||e.ticket_id||'&version='||e.source_id;
 ELSIF e.kind IN ('dispatch_assigned','vendor_time_confirmed') THEN
  SELECT j.id,secret.token,p.address_display,p.timezone INTO s FROM public.repair_vendor_jobs j
  JOIN public.repair_vendor_secrets secret ON secret.job_id=j.id
  JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
  JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
  WHERE j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.vendor_contact_id=r.contact_id AND j.active AND j.revoked_at IS NULL
   AND j.expires_at>clock_timestamp() AND j.scope='case_collaboration' AND j.sharing_approved_at IS NOT NULL
   AND t.assigned_vendor_contact_id=r.contact_id AND t.status NOT IN ('closed','cancelled')
   AND ((e.kind='dispatch_assigned' AND j.id=e.source_id) OR (e.kind='vendor_time_confirmed' AND EXISTS(
    SELECT 1 FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
    WHERE tr.org_id=p_org AND tr.id=e.source_id AND tr.response='accepted' AND a.repair_vendor_job_id=j.id)));
  IF s.token IS NULL THEN dest:=NULL; ELSE dest:='/v/'||s.token; END IF;
  IF e.kind='vendor_time_confirmed' THEN
   SELECT jsonb_build_object('date',to_char(a.proposed_start AT TIME ZONE s.timezone,'YYYY-MM-DD'),
    'time',to_char(a.proposed_start AT TIME ZONE s.timezone,'HH24:MI'),'address',s.address_display) INTO vars
   FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
   WHERE tr.org_id=p_org AND tr.id=e.source_id;
  END IF;
 ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
  SELECT p.paid_on INTO s FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id;
  dest:='/m/payments?month='||to_char(s.paid_on,'YYYY-MM')||'&tab=all&bill='||e.lease_id||'&payment='||e.source_id;
 ELSIF e.kind='tenant_joined' THEN
  IF e.source_table='invitations' THEN
   SELECT c.display_name AS name,c.id INTO s FROM public.invitations i JOIN public.contacts c ON c.org_id=i.org_id AND c.id=i.contact_id WHERE i.org_id=p_org AND i.id=e.source_id;
  ELSE
   SELECT coalesce(c.display_name,b.entered_name,b.display_name) AS name,c.id FROM app.unit_bindings b
   LEFT JOIN public.contacts c ON c.org_id=b.org_id AND c.id=b.contact_id WHERE b.org_id=p_org AND b.id=e.source_id INTO s;
  END IF;
  vars:=jsonb_build_object('tenant',s.name);dest:='/m/tenants/'||s.id;
 ELSE RETURN NULL;
 END IF;
 IF dest IS NULL THEN RETURN NULL; END IF;
 n:=d.notification_id;
 IF n IS NULL THEN
  INSERT INTO public.notifications(org_id,event_type,template_key,recipient_user_id,recipient_contact_id,lease_id,locale,payload,related_table,related_id,dedupe_key)
  VALUES(p_org,e.kind,'b120.'||e.kind,r.principal_id,r.contact_id,e.lease_id,locale,'{"source":"b120","policy":"v3"}',e.source_table,e.source_id,'b120:'||r.id)
  RETURNING id INTO n;
  UPDATE app.b120_handoff_deliveries SET notification_id=n WHERE claim_id=d.claim_id;
 END IF;
 IF r.persona<>'staff' AND app.b033_push_enabled(p_org) AND app.b033_portal_enabled(p_org,r.persona)
 AND (e.kind<>'payment_confirmed' OR app.b120_flag(p_org,'line_rent_push'))
 AND (e.kind NOT IN ('repair_approval_requested','vendor_time_confirmed') OR app.b120_flag(p_org,'line_repair_push'))
 AND (r.persona<>'vendor' OR app.b120_flag(p_org,'line_dispatch_push')) THEN
  channel:=app.b033_selected_channel(p_org);
  SELECT al.id INTO link FROM public.line_account_links al WHERE al.org_id=p_org AND al.contact_id=r.contact_id
   AND al.line_channel_id=channel AND al.persona=r.persona AND al.status='linked' AND al.unlinked_at IS NULL
   AND al.is_friend AND al.notification_opt_in ORDER BY al.linked_at DESC,al.id LIMIT 1;
  SELECT (SELECT cfg.liff_id FROM app.b033_liff_entry_config(p_org,r.persona) cfg) INTO liff FROM public.line_channels ch WHERE ch.id=channel;
 END IF;
 RETURN jsonb_build_object('kind',e.kind,'persona',r.persona,'contactId',r.contact_id,'claimId',d.claim_id,
 'notificationId',n,'channelId',channel,'linkId',link,'liffId',liff,'liffMode',CASE WHEN app.b033_unified_enabled(p_org) THEN 'unified' ELSE 'legacy' END,'email',email,'locale',locale,'company',company,'vars',vars,'destination',dest);
END $$;

REVOKE ALL ON FUNCTION app.b033_liff_configure_unified(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b033_liff_configure_unified(uuid,text) TO service_role;
REVOKE ALL ON FUNCTION app.b033_unified_enabled(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b033_unified_enabled(uuid) TO service_role;
REVOKE ALL ON FUNCTION app.b033_liff_entry_config(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b033_liff_entry_config(uuid,text) TO service_role;
REVOKE ALL ON FUNCTION app.b033_liff_bound(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b033_liff_bound(uuid,text) TO service_role;
REVOKE ALL ON FUNCTION app.b033_liff_preference(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b033_liff_preference(uuid,text) TO service_role;
REVOKE ALL ON FUNCTION app.b033_liff_remember(text,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b033_liff_remember(text,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION app.b033_liff_dismiss(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b033_liff_dismiss(text) TO service_role;
REVOKE ALL ON FUNCTION app.b033_liff_config_guard() FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
