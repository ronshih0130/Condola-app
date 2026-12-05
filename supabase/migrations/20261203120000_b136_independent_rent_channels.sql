-- B-136 G4 draft: independent rent channel ownership, no LINE-originated Email.
-- No historical rows or flags altered. Keep payment-result and non-rent gateways unchanged.
-- CANDIDATE ONLY: no application before full disposable CI, independent review, and PE/Ron approval.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $b136_preflight$
BEGIN
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b037_prepare(uuid,uuid,timestamptz)'::regprocedure) IS DISTINCT FROM '500302f7cb7b1d4e5d781b54f4222877bec5d99210c3397ef7e74c3a3b77c65d' THEN
  RAISE EXCEPTION 'B136 preflight: b037_prepare(uuid,uuid,timestamptz) changed' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b037_resolve(uuid)'::regprocedure) IS DISTINCT FROM 'eead5b94575cfcd535f504eebc5180d3e09a402bbf7e37c8d168d7e2546bfff9' THEN
  RAISE EXCEPTION 'B136 preflight: b037_resolve(uuid) changed' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b037_push_fallback(uuid,uuid,uuid,uuid,text,uuid)'::regprocedure) IS DISTINCT FROM '9bb1cfec9964819fd5441d6d8ad06aad031af2f6877877a5709d80fe3dbaa6fe' THEN
  RAISE EXCEPTION 'B136 preflight: b037_push_fallback(uuid,uuid,uuid,uuid,text,uuid) changed' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b033_push_expire(uuid)'::regprocedure) IS DISTINCT FROM 'c801cd32e39efda2a86d1db0692800aabe208156c70f7ff018bc4fbc0b9ab003' THEN
  RAISE EXCEPTION 'B136 preflight: b033_push_expire(uuid) changed' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b010_schedule_rent(uuid,uuid,timestamptz)'::regprocedure) IS DISTINCT FROM 'f4eab09e5ed263105e5c3feb7c070bd258a857427010d11f364aa19962fe77f5' THEN
  RAISE EXCEPTION 'B136 preflight: b010_schedule_rent(uuid,uuid,timestamptz) changed' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b028_delivery_claim(uuid,text,integer,integer)'::regprocedure) IS DISTINCT FROM '546fec09af74b42301d588340826ec168f6d545b9462814cd81900dda6978c4a' THEN
  RAISE EXCEPTION 'B136 preflight: b028_delivery_claim(uuid,text,integer,integer) changed' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b028_delivery_complete(uuid,text,text,text,text)'::regprocedure) IS DISTINCT FROM 'e5605da76cb56a0c68127a42eb0fe83ee9bd66e25d03ee3e09fb03d46b445829' THEN
  RAISE EXCEPTION 'B136 preflight: b028_delivery_complete(uuid,text,text,text,text) changed' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b037_mark(uuid,uuid)'::regprocedure) IS DISTINCT FROM 'cc820a2da8ffc280103adac4aa23a83aaa261987d1003d41824a47028dfebbf8' THEN
  RAISE EXCEPTION 'B136 preflight: b037_mark changed' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b037_pending(timestamptz,integer)'::regprocedure) IS DISTINCT FROM 'ca0bbd12e0dee99e22b32a1e96694a0883884ed8d44572db15e0ed6911662f26' THEN
  RAISE EXCEPTION 'B136 preflight: b037_pending changed' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b037_open(timestamptz,integer)'::regprocedure) IS DISTINCT FROM '1104e30f90c7d71dffe37c1ba4f95dd1530cf0dc25a69f6b1822e1471382f86a' THEN
  RAISE EXCEPTION 'B136 preflight: b037_open changed' USING ERRCODE='23514'; END IF;
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='app.b037_claim(uuid,uuid,timestamptz)'::regprocedure) IS DISTINCT FROM '9126bfab287a7fc01285ca74e71056c762deb855db0f11889866320f9b6a1334' THEN
  RAISE EXCEPTION 'B136 preflight: b037_claim changed' USING ERRCODE='23514'; END IF;
END $b136_preflight$;

-- Existing terminal record still fences retries; a rent LINE terminal decision need
-- not have an Email claim. All older and non-rent records retain the nonnull invariant.
ALTER TABLE app.b033_push_fallbacks ADD COLUMN rent_independent boolean NOT NULL DEFAULT false;
ALTER TABLE app.b033_push_fallbacks ALTER COLUMN email_claim_id DROP NOT NULL;
ALTER TABLE app.b033_push_fallbacks ADD CONSTRAINT b136_terminal_email_owner
 CHECK (email_claim_id IS NOT NULL OR rent_independent);

CREATE FUNCTION app.b136_keep_rent_event(p_org uuid,p_event uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT app.b120_legacy_allowed(p_org) IS TRUE AND app.b037_enabled(p_org) IS TRUE AND EXISTS (
  SELECT 1 FROM app.b010_source_events e
  JOIN public.lease_parties lp ON lp.org_id=e.org_id AND lp.lease_id=e.lease_id
  WHERE e.org_id=p_org AND e.id=p_event AND e.kind IN ('rent_due','rent_overdue')
   AND lp.role IN ('primary','co_tenant') AND app.b037_recipient_reason(p_org,p_event,lp.contact_id)='eligible'
 );
$$;
REVOKE ALL ON FUNCTION app.b136_keep_rent_event(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- A v3 recipient admission is independent of either provider. No address or message
-- content is persisted. The invoice/kind identity survives due-date edits and retries.
CREATE TABLE app.b136_rent_event_owners (
 org_id uuid NOT NULL, event_id uuid NOT NULL,
 PRIMARY KEY(org_id,event_id),
 FOREIGN KEY(org_id,event_id) REFERENCES app.b010_source_events(org_id,id)
);
ALTER TABLE app.b136_rent_event_owners ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b136_rent_event_owners FROM PUBLIC,anon,authenticated,service_role;

CREATE TABLE app.b136_rent_admissions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL REFERENCES public.organizations(id),
 event_id uuid NOT NULL, invoice_id uuid NOT NULL, contact_id uuid NOT NULL,
 principal_id uuid REFERENCES auth.users(id),
 kind text NOT NULL CHECK(kind IN ('rent_due','rent_overdue')),
 line_bound boolean NOT NULL, line_planned boolean NOT NULL, email_planned boolean NOT NULL,
 admitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(org_id,id), UNIQUE(org_id,invoice_id,kind,contact_id),
 FOREIGN KEY(org_id,event_id) REFERENCES app.b136_rent_event_owners(org_id,event_id),
 FOREIGN KEY(org_id,invoice_id) REFERENCES public.invoices(org_id,id),
 FOREIGN KEY(org_id,contact_id) REFERENCES public.contacts(org_id,id)
);
CREATE UNIQUE INDEX b136_admission_principal ON app.b136_rent_admissions(org_id,invoice_id,kind,principal_id)
 WHERE principal_id IS NOT NULL;
ALTER TABLE app.b136_rent_admissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b136_rent_admissions FROM PUBLIC,anon,authenticated,service_role;

-- V3 remains separate from the old B037 pathway: preserve B120's brand boundary
-- for all existing payment, repair and dispatch notifications.
CREATE FUNCTION app.b136_v3_enabled(p_org uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT app.b120_enabled(p_org,current_setting('app.b120_env_v2',true)='true') IS TRUE
  AND app.b028_delivery_enabled(p_org) IS TRUE
  AND EXISTS(SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='rent_reminders_v2'
   WHERE o.id=p_org AND o.environment='live' AND o.live_org_id IS NULL
    AND o.feature_flags->'rent_reminders_v2'='true'::jsonb AND f.value->'enabled'='true'::jsonb
    AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text));
$$;

-- Separate personal action preference (PLT-55-AC5), not an alias of due_enabled.
-- Existing B010 eligibility and company switch are retained at source/dispatch.
CREATE FUNCTION app.b136_tenant_current(p_org uuid,p_event uuid,p_contact uuid,p_principal uuid,p_instant timestamptz)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT app.b136_v3_enabled(p_org) IS TRUE
  AND app.b037_event_reason(p_org,p_event,p_instant)='eligible'
  AND app.b037_recipient_reason(p_org,p_event,p_contact)='eligible'
  AND EXISTS(SELECT 1 FROM public.organizations o WHERE o.id=p_org
   AND coalesce(o.settings->>'email_tenant_rent_overdue','true')<>'false')
  AND EXISTS(SELECT 1 FROM app.b010_source_events e JOIN public.invoices i ON i.org_id=e.org_id AND i.id=e.invoice_id
   JOIN public.contacts c ON c.org_id=e.org_id AND c.id=p_contact
   WHERE e.org_id=p_org AND e.id=p_event AND c.archived_at IS NULL AND c.is_tenant
    AND c.user_id IS NOT DISTINCT FROM p_principal
    AND ((e.kind='rent_due' AND e.local_date-i.due_date=-3) OR (e.kind='rent_overdue' AND e.local_date-i.due_date=1)))
  AND NOT EXISTS(SELECT 1 FROM app.b120_handoff_preferences p WHERE p.org_id=p_org AND p.persona='tenant'
   AND (p.contact_id=p_contact OR (p_principal IS NOT NULL AND p.principal_id=p_principal)) AND NOT p.handoff_action);
$$;

-- Address existence is deliberately separate from send eligibility. An opt-out,
-- quota failure, unavailable channel or disabled flag is not "unbound".
CREATE FUNCTION app.b136_line_bound(p_org uuid,p_contact uuid,p_principal uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT p_principal IS NOT NULL AND EXISTS(
  SELECT 1 FROM public.line_account_links l JOIN app.b033_line_identities i ON i.id=l.login_identity_id AND i.line_channel_id=l.line_channel_id
  WHERE l.org_id=p_org AND l.contact_id=p_contact AND l.status='linked' AND l.unlinked_at IS NULL
   AND l.identity_verified_at IS NOT NULL AND i.status='linked' AND i.unlinked_at IS NULL AND i.user_id=p_principal
   AND (l.persona='tenant' OR (l.persona IS NULL AND i.persona='tenant')));
$$;

-- Only a verified, currently consenting tenant binding counts as an available LINE
-- target. No check depends on a raw provider address, or on the Email presence.
CREATE FUNCTION app.b136_line_available(p_org uuid,p_contact uuid,p_principal uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT app.b033_push_enabled(p_org) IS TRUE AND app.b120_flag(p_org,'line_rent_push') IS TRUE
  AND app.b033_portal_enabled(p_org,'tenant') IS TRUE AND EXISTS(
   SELECT 1 FROM public.line_account_links l JOIN app.b033_line_identities i
    ON i.id=l.login_identity_id AND i.line_channel_id=l.line_channel_id
   JOIN public.line_channels ch ON ch.id=l.line_channel_id
   WHERE l.org_id=p_org AND l.contact_id=p_contact AND l.line_channel_id=app.b033_selected_channel(p_org)
    AND ch.is_active AND ch.tenant_config_verified_at IS NOT NULL
    AND l.status='linked' AND l.unlinked_at IS NULL AND l.identity_verified_at IS NOT NULL
    AND l.is_friend AND l.notification_opt_in AND i.friend_state AND i.status='linked' AND i.unlinked_at IS NULL
    AND p_principal IS NOT NULL AND i.user_id=p_principal
    AND ((l.persona='tenant') OR (l.persona IS NULL AND i.persona='tenant'))
    AND CASE WHEN app.b033_unified_enabled(p_org) THEN
      (SELECT cfg.liff_id IS NOT NULL FROM app.b033_liff_entry_config(p_org,'tenant') cfg)
     ELSE nullif(ch.liff_id_tenant,'') IS NOT NULL END);
$$;

-- Source-only admission: invoked by B010 in the same trusted transaction that
-- inserted a new event. Never rediscover historical recipients or backfill.
CREATE FUNCTION app.b136_admit_rent(p_org uuid,p_event uuid,p_instant timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE e app.b010_source_events%ROWTYPE;
BEGIN
 IF app.b120_brand(p_org,current_setting('app.b120_env_v2',true)='true') IS NOT TRUE THEN RETURN false; END IF;
 SELECT * INTO e FROM app.b010_source_events x WHERE x.org_id=p_org AND x.id=p_event
  AND x.kind IN ('rent_due','rent_overdue') AND x.xmin=pg_catalog.xid(pg_catalog.pg_current_xact_id_if_assigned());
 IF NOT FOUND THEN RETURN false; END IF;
 -- Source ownership survives opt-out, no contact, disallowed offset, flags
 -- and brand rollback. This marker alone admits no delivery.
 INSERT INTO app.b136_rent_event_owners(org_id,event_id) VALUES(p_org,p_event) ON CONFLICT DO NOTHING;
 IF app.b136_v3_enabled(p_org) IS NOT TRUE THEN RETURN true; END IF;
 INSERT INTO app.b136_rent_admissions(org_id,event_id,invoice_id,kind,contact_id,principal_id,line_bound,line_planned,email_planned)
 SELECT p_org,e.id,e.invoice_id,e.kind,c.id,c.user_id,app.b136_line_bound(p_org,c.id,c.user_id),
  app.b136_line_available(p_org,c.id,c.user_id),nullif(btrim(c.email::text),'') IS NOT NULL
 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
 WHERE lp.org_id=p_org AND lp.lease_id=e.lease_id AND lp.role IN ('primary','co_tenant')
  AND app.b136_tenant_current(p_org,e.id,c.id,c.user_id,p_instant) IS TRUE
  -- Earlier local-only B010 offsets are not sends. Do not block the approved
  -- -3/+1 occurrence merely because a prior offset existed. A prior actual or
  -- potentially handed-off legacy attempt for the same recipient/kind fences it.
  AND NOT EXISTS(SELECT 1 FROM app.b010_source_events prev
   JOIN app.b037_rent_push_claims lc ON lc.org_id=prev.org_id AND lc.event_id=prev.id
   JOIN public.notifications ln ON ln.org_id=lc.org_id AND ln.id=lc.notification_id
   LEFT JOIN app.b033_push_reservations qr ON qr.org_id=lc.org_id AND qr.claim_id=lc.claim_id
   WHERE prev.org_id=p_org AND prev.invoice_id=e.invoice_id AND prev.kind=e.kind AND prev.id<>e.id
    AND (lc.recipient_contact_id=c.id OR (c.user_id IS NOT NULL AND ln.recipient_user_id=c.user_id))
    AND (lc.state='sent' OR qr.status IN ('settled','dispatching','unknown','expired')
     OR EXISTS(SELECT 1 FROM app.b028_delivery_attempts old_email
      WHERE old_email.org_id=p_org AND old_email.source_kind='line_notification' AND old_email.source_id=lc.notification_id
       AND old_email.channel='email' AND old_email.status IN ('queued','claimed','accepted','unknown'))))
 ORDER BY (lp.role='primary') DESC,c.id
 ON CONFLICT DO NOTHING;
 -- One independently admitted Email attempt per recipient; the local B010 capture
 -- remains evidence only and does not contact a provider.
 PERFORM app.b028_attempt_insert(p_org,'b136_rent',a.id,'tenant:'||a.contact_id::text,'email')
 FROM app.b136_rent_admissions a WHERE a.org_id=p_org AND a.event_id=p_event AND a.email_planned;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION app.b136_v3_enabled(uuid),app.b136_tenant_current(uuid,uuid,uuid,uuid,timestamptz),
 app.b136_line_bound(uuid,uuid,uuid),app.b136_line_available(uuid,uuid,uuid),app.b136_admit_rent(uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.b136_admission_current(p_org uuid,p_admission uuid,p_instant timestamptz) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b136_rent_admissions a
   WHERE a.org_id=p_org AND a.id=p_admission
    AND a.admitted_at>=coalesce((SELECT max(t.became_on_at) FROM app.b120_admission_epochs t WHERE t.org_id=p_org),'-infinity'::timestamptz)
    AND a.admitted_at>=coalesce((SELECT max(t.became_on_at) FROM app.b028_delivery_on_transitions t WHERE t.org_id=p_org),'-infinity'::timestamptz)
    AND app.b136_tenant_current(p_org,a.event_id,a.contact_id,a.principal_id,p_instant) IS TRUE);
$$;

CREATE FUNCTION app.b136_email_claim_current(p_org uuid,p_attempt uuid,p_instant timestamptz) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b028_delivery_attempts d
  JOIN app.b136_rent_admissions a ON a.org_id=d.org_id AND a.id=d.source_id
  JOIN public.contacts c ON c.org_id=a.org_id AND c.id=a.contact_id
  WHERE d.org_id=p_org AND d.id=p_attempt AND d.source_kind='b136_rent' AND d.channel='email'
   AND d.recipient_key='tenant:'||a.contact_id::text AND a.email_planned
   AND nullif(btrim(c.email::text),'') IS NOT NULL
   AND app.b136_admission_current(p_org,a.id,p_instant) IS TRUE);
$$;

-- Uses the existing provider-start fence. This is a claimed-attempt read of
-- current facts, not a new admission, and its return contains no bearer link.
CREATE FUNCTION app.b136_email_start(p_org uuid,p_attempt uuid,p_token text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE d app.b028_delivery_attempts%ROWTYPE; a app.b136_rent_admissions%ROWTYPE; ctx jsonb;
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text THEN RETURN NULL; END IF;
 SELECT * INTO d FROM app.b028_delivery_attempts x WHERE x.org_id=p_org AND x.id=p_attempt FOR UPDATE;
 IF NOT FOUND OR d.source_kind<>'b136_rent' OR d.channel<>'email' OR d.status<>'claimed'
  OR d.claim_expires_at<=clock_timestamp() OR d.claim_token_hash IS DISTINCT FROM encode(public.digest(p_token,'sha256'),'hex')
  OR d.b120_provider_started_at IS NOT NULL THEN RETURN NULL; END IF;
 SELECT * INTO a FROM app.b136_rent_admissions x WHERE x.org_id=p_org AND x.id=d.source_id;
 IF NOT FOUND THEN RETURN NULL; END IF;
 PERFORM 1 FROM public.leases l JOIN app.b010_source_events e ON e.org_id=l.org_id AND e.lease_id=l.id
  WHERE l.org_id=p_org AND e.id=a.event_id FOR SHARE OF l;
 PERFORM 1 FROM public.invoices i WHERE i.org_id=p_org AND i.id=a.invoice_id FOR SHARE;
 PERFORM 1 FROM public.contacts c WHERE c.org_id=p_org AND c.id=a.contact_id FOR SHARE;
 IF app.b136_email_claim_current(p_org,p_attempt,clock_timestamp()) IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT jsonb_build_object('kind',a.kind,'email',btrim(c.email::text),'locale',c.locale,'name',c.display_name,
  'company',o.name,'companyEmail',o.contact_email::text,'companyPhone',o.contact_phone,'dueDate',i.due_date::text,
  'periodStart',i.period_start::text,'balanceMinor',i.balance_minor::text,'currency',i.currency::text,
  'address',coalesce(nullif(p.address_display,''),p.name),'unitLabel',u.label,'roomLabel',r.label)
 INTO ctx FROM public.contacts c JOIN public.organizations o ON o.id=c.org_id
 JOIN public.invoices i ON i.org_id=c.org_id AND i.id=a.invoice_id
 JOIN public.leases l ON l.org_id=i.org_id AND l.id=i.lease_id
 JOIN public.properties p ON p.org_id=i.org_id AND p.id=i.property_id
 JOIN public.units u ON u.org_id=l.org_id AND u.id=l.unit_id
 LEFT JOIN public.rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
 WHERE c.org_id=p_org AND c.id=a.contact_id;
 IF ctx IS NULL THEN RETURN NULL; END IF;
 UPDATE app.b028_delivery_attempts SET b120_provider_started_at=clock_timestamp() WHERE id=p_attempt AND org_id=p_org;
 RETURN ctx;
END $$;

CREATE FUNCTION app.b136_email_cancel(p_org uuid,p_attempt uuid,p_token text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text THEN
  RAISE EXCEPTION 'B136 scope' USING ERRCODE='42501'; END IF;
 UPDATE app.b028_delivery_attempts d SET status='failed',failure_code='b136_context_unavailable',
  claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
 WHERE d.org_id=p_org AND d.id=p_attempt AND d.source_kind='b136_rent' AND d.channel='email'
  AND d.status='claimed' AND d.claim_expires_at>clock_timestamp()
  AND d.claim_token_hash=encode(public.digest(p_token,'sha256'),'hex');
END $$;

REVOKE ALL ON FUNCTION app.b136_admission_current(uuid,uuid,timestamptz),app.b136_email_claim_current(uuid,uuid,timestamptz),
 app.b136_email_start(uuid,uuid,text),app.b136_email_cancel(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b136_email_start(uuid,uuid,text),app.b136_email_cancel(uuid,uuid,text) TO service_role;

-- Ownership is persisted even if the brand or delivery gates later turn OFF.
-- A v3 admitted occurrence must never be picked up by legacy discovery.
CREATE FUNCTION app.b136_owned_event(p_org uuid,p_event uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b136_rent_event_owners a WHERE a.org_id=p_org AND a.event_id=p_event);
$$;
CREATE FUNCTION app.b136_owned_claim(p_org uuid,p_claim uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b037_rent_push_claims c JOIN app.b136_rent_admissions a
  ON a.org_id=c.org_id AND a.event_id=c.event_id AND a.contact_id=c.recipient_contact_id AND a.kind=c.kind
  WHERE c.org_id=p_org AND c.claim_id=p_claim);
$$;
REVOKE ALL ON FUNCTION app.b136_owned_event(uuid,uuid),app.b136_owned_claim(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The new v3 LINE path is admitted only by a committed B136 source row. It
-- reuses B037/B033 durable claim IDs and quotas without opening legacy B037.
CREATE FUNCTION app.b136_line_scope(p_org uuid,p_claim uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT app.b136_v3_enabled(p_org) IS TRUE AND app.b033_push_enabled(p_org) IS TRUE
  AND app.b120_flag(p_org,'line_rent_push') IS TRUE AND app.b033_portal_enabled(p_org,'tenant') IS TRUE
  AND EXISTS(SELECT 1 FROM app.b037_rent_push_claims c JOIN app.b136_rent_admissions a
   ON a.org_id=c.org_id AND a.event_id=c.event_id AND a.contact_id=c.recipient_contact_id AND a.kind=c.kind
   WHERE c.org_id=p_org AND c.claim_id=p_claim AND a.line_planned);
$$;

CREATE FUNCTION app.b136_line_current(p_org uuid,p_claim uuid,p_instant timestamptz) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT app.b136_line_scope(p_org,p_claim) IS TRUE AND EXISTS(
  SELECT 1 FROM app.b037_rent_push_claims c JOIN app.b136_rent_admissions a
   ON a.org_id=c.org_id AND a.event_id=c.event_id AND a.contact_id=c.recipient_contact_id AND a.kind=c.kind
  WHERE c.org_id=p_org AND c.claim_id=p_claim AND c.state='claimed'
   AND app.b136_admission_current(p_org,a.id,p_instant) IS TRUE);
$$;

CREATE FUNCTION app.b136_pending_line(p_org uuid,p_instant timestamptz,p_limit int DEFAULT 25)
RETURNS TABLE(admission_id uuid) LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT a.id FROM app.b136_rent_admissions a LEFT JOIN app.b037_rent_push_claims c
  ON c.org_id=a.org_id AND c.event_id=a.event_id AND c.recipient_contact_id=a.contact_id AND c.kind=a.kind
 WHERE a.org_id=p_org AND p_limit BETWEEN 1 AND 100 AND p_instant IS NOT NULL AND a.line_planned
  AND app.b136_v3_enabled(p_org) IS TRUE AND app.b033_push_enabled(p_org) IS TRUE
  AND app.b120_flag(p_org,'line_rent_push') IS TRUE AND app.b033_portal_enabled(p_org,'tenant') IS TRUE
  AND (c.claim_id IS NULL OR c.state='claimed')
  AND app.b136_admission_current(p_org,a.id,p_instant) IS TRUE
 ORDER BY c.attempted_at NULLS FIRST,a.admitted_at,a.id LIMIT p_limit
$$;

CREATE FUNCTION app.b136_claim_line(p_org uuid,p_admission uuid,p_instant timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE a app.b136_rent_admissions%ROWTYPE; e app.b010_source_events%ROWTYPE; n uuid; v_claim uuid; v_offset int;
BEGIN
 IF app.b136_v3_enabled(p_org) IS NOT TRUE OR app.b033_push_enabled(p_org) IS NOT TRUE
  OR app.b120_flag(p_org,'line_rent_push') IS NOT TRUE OR app.b033_portal_enabled(p_org,'tenant') IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT * INTO a FROM app.b136_rent_admissions x WHERE x.org_id=p_org AND x.id=p_admission AND x.line_planned;
 IF NOT FOUND OR a.admitted_at IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO e FROM app.b010_source_events x WHERE x.org_id=p_org AND x.id=a.event_id AND x.invoice_id=a.invoice_id AND x.kind=a.kind;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF EXISTS(SELECT 1 FROM app.b010_source_events x WHERE x.id=e.id AND x.org_id=p_org
   AND x.xmin=pg_catalog.xid(pg_catalog.pg_current_xact_id_if_assigned())) THEN RETURN NULL; END IF;
 PERFORM 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=e.lease_id FOR SHARE;
 PERFORM 1 FROM public.invoices i WHERE i.org_id=p_org AND i.id=a.invoice_id AND i.lease_id=e.lease_id FOR UPDATE;
 PERFORM pg_advisory_xact_lock(hashtextextended('b136:'||p_admission::text,136));
 IF app.b136_admission_current(p_org,p_admission,p_instant) IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT c.claim_id INTO v_claim FROM app.b037_rent_push_claims c WHERE c.org_id=p_org AND c.event_id=a.event_id
  AND c.recipient_contact_id=a.contact_id AND c.kind=a.kind;
 IF v_claim IS NOT NULL THEN RETURN v_claim; END IF;
 SELECT e.local_date-i.due_date INTO v_offset FROM public.invoices i WHERE i.org_id=p_org AND i.id=a.invoice_id;
 INSERT INTO public.notifications(org_id,event_type,template_key,recipient_user_id,recipient_contact_id,lease_id,locale,
  payload,related_table,related_id,scheduled_for,dedupe_key)
 SELECT p_org,a.kind,'line.'||a.kind||'.v1',a.principal_id,a.contact_id,e.lease_id,CASE WHEN ct.locale='en' THEN 'en' ELSE 'zh-TW' END,
  jsonb_build_object('source','b136','version',1,'offset',v_offset),'invoices',a.invoice_id,clock_timestamp(),'b136:'||a.id::text
 FROM public.contacts ct WHERE ct.org_id=p_org AND ct.id=a.contact_id
 ON CONFLICT(org_id,dedupe_key) DO NOTHING RETURNING id INTO n;
 IF n IS NULL THEN SELECT x.id INTO n FROM public.notifications x WHERE x.org_id=p_org AND x.dedupe_key='b136:'||a.id::text; END IF;
 INSERT INTO app.b037_rent_push_claims(org_id,event_id,kind,version,recipient_contact_id,reminder_offset,lease_id,notification_id)
 VALUES(p_org,a.event_id,a.kind,1,a.contact_id,v_offset,e.lease_id,n) ON CONFLICT DO NOTHING RETURNING claim_id INTO v_claim;
 IF v_claim IS NULL THEN SELECT c.claim_id INTO v_claim FROM app.b037_rent_push_claims c WHERE c.org_id=p_org AND c.event_id=a.event_id AND c.recipient_contact_id=a.contact_id AND c.kind=a.kind; END IF;
 RETURN v_claim;
END $$;

REVOKE ALL ON FUNCTION app.b136_line_scope(uuid,uuid),app.b136_line_current(uuid,uuid,timestamptz),
 app.b136_pending_line(uuid,timestamptz,int),app.b136_claim_line(uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b136_line_scope(uuid,uuid),app.b136_line_current(uuid,uuid,timestamptz),
 app.b136_pending_line(uuid,timestamptz,int),app.b136_claim_line(uuid,uuid,timestamptz) TO service_role;

-- Service read after the caller has authorized the invoice/persona. No provider
-- address, message, claim token or unrelated contact is returned. Accepted is the
-- provider handoff evidence, never local capture, queued, unknown or delivered/read.
CREATE FUNCTION app.b136_status(p_org uuid,p_invoice uuid,p_contact uuid,p_kind text)
RETURNS TABLE(line_sent boolean,email_sent boolean,line_bound boolean,email_present boolean,pending boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT coalesce(r.status='settled',false),coalesce(d.status='accepted',false),a.line_bound,a.email_planned,
  (app.b136_admission_current(p_org,a.id,clock_timestamp()) IS TRUE AND (
   (a.line_planned AND app.b033_push_enabled(p_org) IS TRUE AND app.b120_flag(p_org,'line_rent_push') IS TRUE
    AND app.b033_portal_enabled(p_org,'tenant') IS TRUE
    AND (c.claim_id IS NULL OR (c.state='claimed' AND (r.claim_id IS NULL OR r.status IN ('reserved','dispatching','unknown','released'))
     AND NOT EXISTS(SELECT 1 FROM app.b033_push_fallbacks f WHERE f.org_id=a.org_id AND f.claim_id=c.claim_id))))
   OR (a.email_planned AND d.status IN ('queued','claimed') AND app.b136_email_claim_current(p_org,d.id,clock_timestamp()) IS TRUE))) IS TRUE
 FROM app.b136_rent_admissions a
 LEFT JOIN app.b037_rent_push_claims c ON c.org_id=a.org_id AND c.event_id=a.event_id AND c.recipient_contact_id=a.contact_id AND c.kind=a.kind
 LEFT JOIN app.b033_push_reservations r ON r.org_id=c.org_id AND r.claim_id=c.claim_id AND r.notification_id=c.notification_id
 LEFT JOIN app.b028_delivery_attempts d ON d.org_id=a.org_id AND d.source_kind='b136_rent' AND d.source_id=a.id
  AND d.recipient_key='tenant:'||a.contact_id::text AND d.channel='email'
 WHERE current_setting('app.active_org_id',true)=p_org::text AND a.org_id=p_org AND a.invoice_id=p_invoice
  AND a.contact_id=p_contact AND a.kind=p_kind;
$$;
REVOKE ALL ON FUNCTION app.b136_status(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b136_status(uuid,uuid,uuid,text) TO service_role;

-- Exact narrow change to B124's current body; preserve all other predicates and locks.
DO $b136_producer$
DECLARE v_def text;
 v_old constant text:='IF v_count=0 THEN DELETE FROM app.b010_source_events WHERE id=v_event; RETURN NULL; END IF;';
 v_new constant text:='IF app.b136_admit_rent(p_org,v_event,p_instant) IS NOT TRUE AND v_count=0 AND app.b136_keep_rent_event(p_org,v_event) IS NOT TRUE THEN DELETE FROM app.b010_source_events WHERE id=v_event; RETURN NULL; END IF;';
BEGIN
 SELECT pg_get_functiondef('app.b010_schedule_rent(uuid,uuid,timestamptz)'::regprocedure) INTO v_def;
 IF (length(v_def)-length(replace(v_def,v_old,'')))/length(v_old)<>1 THEN
  RAISE EXCEPTION 'B136 producer preimage mismatch' USING ERRCODE='23514'; END IF;
 EXECUTE replace(v_def,v_old,v_new);
END $b136_producer$;

CREATE OR REPLACE FUNCTION app.b037_resolve(p_claim uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE c app.b037_rent_push_claims%ROWTYPE; v_reason text; v_email uuid;
BEGIN
 SELECT * INTO c FROM app.b037_rent_push_claims x WHERE x.claim_id=p_claim;
 IF NOT FOUND OR c.state<>'claimed' THEN RETURN NULL; END IF;
 IF EXISTS(SELECT 1 FROM app.b033_push_reservations r WHERE r.claim_id=p_claim AND r.org_id=c.org_id
   AND r.notification_id=c.notification_id AND r.status='settled') THEN
  UPDATE app.b037_rent_push_claims x SET state='sent',updated_at=clock_timestamp() WHERE x.claim_id=p_claim;
  RETURN 'sent';
 END IF;
 SELECT f.reason INTO v_reason FROM app.b033_push_fallbacks f WHERE f.claim_id=p_claim AND f.org_id=c.org_id AND f.notification_id=c.notification_id;
 IF v_reason IS NULL THEN
  SELECT 'line_unknown_possible_duplicate' INTO v_reason FROM app.b033_push_reservations r
   WHERE r.claim_id=p_claim AND r.org_id=c.org_id AND r.notification_id=c.notification_id AND r.status='expired' AND r.fallback_claim_id IS NOT NULL;
 END IF;
 IF v_reason IS NULL THEN RETURN NULL; END IF;
 v_email:=coalesce((SELECT f.email_claim_id FROM app.b033_push_fallbacks f WHERE f.claim_id=p_claim),
    (SELECT r.fallback_claim_id FROM app.b033_push_reservations r WHERE r.claim_id=p_claim));
 UPDATE app.b037_rent_push_claims x SET state='fallback',reason=v_reason,updated_at=clock_timestamp(),
  email_claim_id=v_email,
  email_owner=CASE WHEN v_email IS NULL THEN NULL WHEN app.b037_email_owner(p_claim) IS NOT NULL THEN 'b010_claim' ELSE 'line_fallback' END
  WHERE x.claim_id=p_claim;
 RETURN 'fallback';
END $$;

CREATE OR REPLACE FUNCTION app.b037_prepare(p_org uuid,p_claim uuid,p_instant timestamptz)
RETURNS TABLE(state text,reason text,notification_id uuid,channel_id uuid,link_id uuid,recipient_contact_id uuid,
 kind text,locale text,company text,amount_minor bigint,currency text,due_date text,liff_id text,line_reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE c app.b037_rent_push_claims%ROWTYPE; e app.b010_source_events%ROWTYPE; v_reason text; v_channel uuid;
 v_reserved boolean; v_link uuid; v_friend boolean; v_opt boolean; v_line text; v_done text; v_owner uuid; v_email uuid;
BEGIN
 IF app.b037_enabled(p_org) IS NOT TRUE AND app.b136_v3_enabled(p_org) IS NOT TRUE THEN
  RETURN QUERY SELECT 'disabled'::text,NULL::text,NULL::uuid,NULL::uuid,NULL::uuid,NULL::uuid,NULL::text,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
 SELECT * INTO c FROM app.b037_rent_push_claims x WHERE x.claim_id=p_claim AND x.org_id=p_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'Claim unavailable' USING ERRCODE='42501'; END IF;
 IF (app.b136_owned_claim(p_org,p_claim) IS TRUE AND app.b136_line_scope(p_org,p_claim) IS NOT TRUE)
  OR (app.b136_owned_claim(p_org,p_claim) IS NOT TRUE AND app.b037_enabled(p_org) IS NOT TRUE) THEN
  RETURN QUERY SELECT 'disabled'::text,NULL::text,NULL::uuid,NULL::uuid,NULL::uuid,NULL::uuid,NULL::text,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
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
 IF v_reason='eligible' AND app.b136_owned_claim(p_org,p_claim) IS TRUE
  AND app.b136_line_current(p_org,p_claim,p_instant) IS NOT TRUE THEN v_reason:='recipient_lease'; END IF;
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
  -- payment results retain legacy fallback. Rent never creates Email from this LINE decision.
  v_owner:=app.b037_email_owner(p_claim);
  v_email:=v_owner;
  IF c.kind NOT IN ('rent_due','rent_overdue') AND v_email IS NULL THEN
   v_email:=app.b028_delivery_enqueue(p_org,'line_notification',c.notification_id,'contact:'||c.recipient_contact_id::text,'email');
  END IF;
  INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
  VALUES(p_org,c.notification_id,c.recipient_contact_id,'line','line_captured','skipped','line_unavailable',false,p_claim)
  ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
  IF v_owner IS NULL AND v_email IS NOT NULL THEN
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(p_org,c.notification_id,c.recipient_contact_id,'email','b028_email','queued','line_unavailable',false,v_email)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
  END IF;
  UPDATE app.b037_rent_push_claims x SET state='fallback',reason='line_unavailable',email_claim_id=v_email,
   email_owner=CASE WHEN v_email IS NULL THEN NULL WHEN v_owner IS NULL THEN 'line_fallback' ELSE 'b010_claim' END,updated_at=clock_timestamp()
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
   AND (app.b136_owned_claim(p_org,p_claim) IS NOT TRUE OR EXISTS(
    SELECT 1 FROM app.b136_rent_admissions a WHERE a.org_id=p_org AND a.event_id=c.event_id AND a.contact_id=c.recipient_contact_id
     AND a.principal_id=i.user_id AND (l.persona='tenant' OR (l.persona IS NULL AND i.persona='tenant'))))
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

CREATE OR REPLACE FUNCTION app.b037_push_fallback(p_channel uuid,p_claim uuid,p_org uuid,p_notification uuid,
 p_reason text,p_owner uuid DEFAULT NULL) RETURNS TABLE(state text,email_claim uuid,reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE r app.b033_push_reservations%ROWTYPE; f app.b033_push_fallbacks%ROWTYPE; v_existing uuid;
 v_contact uuid; v_status public.delivery_status:='skipped'; v_state text; v_kind text;
BEGIN
 BEGIN
  SELECT c.state,c.kind INTO v_state,v_kind FROM app.b037_rent_push_claims c
   WHERE c.claim_id=p_claim AND c.org_id=p_org AND c.notification_id=p_notification FOR SHARE NOWAIT;
 EXCEPTION WHEN lock_not_available THEN
  -- A concurrent recheck holds the claim; never wait (no lock cycle) and write nothing.
  RETURN QUERY SELECT 'busy'::text,NULL::uuid,NULL::text; RETURN;
 END;
 IF v_state IS NULL THEN RAISE EXCEPTION 'Claim unavailable' USING ERRCODE='42501'; END IF;
 IF ((app.b120_legacy_allowed(p_org) IS NOT TRUE OR app.b136_owned_claim(p_org,p_claim) IS TRUE)
  AND app.b136_line_scope(p_org,p_claim) IS NOT TRUE) THEN
  RETURN QUERY SELECT 'disabled'::text,NULL::uuid,NULL::text; RETURN;
 END IF;
 -- A suppressed occurrence never gets an Email, even when an in-flight worker later fails.
 IF v_state='suppressed' THEN RETURN QUERY SELECT 'suppressed'::text,NULL::uuid,NULL::text; RETURN; END IF;
 v_existing:=app.b037_email_owner(p_claim);
 IF v_existing IS NULL AND v_kind NOT IN ('rent_due','rent_overdue') THEN
  RETURN QUERY SELECT * FROM app.b033_push_fallback(p_channel,p_claim,p_org,p_notification,p_reason,p_owner); RETURN;
 END IF;
 IF app.b028_delivery_enabled(p_org) IS NOT TRUE THEN RETURN QUERY SELECT 'fallback_unavailable'::text,NULL::uuid,NULL::text; RETURN; END IF;
 IF app.b033_push_enabled(p_org) IS NOT TRUE THEN RETURN QUERY SELECT 'disabled'::text,NULL::uuid,NULL::text; RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text,33));
 SELECT * INTO f FROM app.b033_push_fallbacks x WHERE x.claim_id=p_claim;
 IF FOUND THEN
  IF ROW(f.org_id,f.notification_id,f.line_channel_id) IS DISTINCT FROM ROW(p_org,p_notification,p_channel) THEN
   RAISE EXCEPTION 'Claim scope mismatch' USING ERRCODE='22023'; END IF;
  RETURN QUERY SELECT 'skipped'::text,f.email_claim_id,f.reason; RETURN;
 END IF;
 SELECT * INTO r FROM app.b033_push_reservations x WHERE x.claim_id=p_claim FOR UPDATE NOWAIT;
 IF FOUND THEN
  IF ROW(r.org_id,r.notification_id,r.line_channel_id) IS DISTINCT FROM ROW(p_org,p_notification,p_channel) THEN
   RAISE EXCEPTION 'Claim scope mismatch' USING ERRCODE='22023'; END IF;
  IF r.status='settled' THEN RETURN QUERY SELECT 'accepted'::text,NULL::uuid,NULL::text; RETURN; END IF;
  IF r.status='expired' THEN RETURN QUERY SELECT 'skipped'::text,r.fallback_claim_id,'line_unknown_possible_duplicate'::text; RETURN; END IF;
  IF r.status='dispatching' AND p_owner IS NOT NULL THEN
   IF app.b033_push_release(p_claim,p_owner) IS NOT TRUE THEN RETURN QUERY SELECT 'unknown'::text,NULL::uuid,NULL::text; RETURN; END IF;
  ELSIF r.status<>'released' THEN RETURN QUERY SELECT 'busy'::text,NULL::uuid,NULL::text; RETURN;
  END IF;
  v_status:='failed';
 END IF;
 SELECT n.recipient_contact_id INTO STRICT v_contact FROM public.notifications n WHERE n.org_id=p_org AND n.id=p_notification;
 INSERT INTO app.b033_push_fallbacks(claim_id,org_id,notification_id,line_channel_id,reason,email_claim_id,rent_independent)
 VALUES(p_claim,p_org,p_notification,p_channel,p_reason,v_existing,v_kind IN ('rent_due','rent_overdue'));
 INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
 VALUES(p_org,p_notification,v_contact,p_channel,'line','line_captured',v_status,p_reason,false,p_claim)
 ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status=excluded.status,error=excluded.error;
 UPDATE app.b033_push_reservations x SET fallback_claim_id=v_existing WHERE x.claim_id=p_claim;
 RETURN QUERY SELECT 'skipped'::text,v_existing,p_reason;
END $$;

CREATE OR REPLACE FUNCTION app.b033_push_expire(p_org uuid) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE r app.b033_push_reservations%ROWTYPE; v_contact uuid; v_email uuid; v_count int:=0; v_state text; v_existing uuid; v_kind text;
BEGIN
 IF p_org IS NULL OR (nullif(current_setting('app.active_org_id',true),'') IS NOT NULL
  AND current_setting('app.active_org_id',true)<>p_org::text) THEN RETURN 0; END IF;
 IF app.b033_push_enabled(p_org) IS NOT TRUE AND NOT app.b120_enabled(p_org,current_setting('app.b120_env_v2',true)='true')
  AND NOT EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.org_id=p_org
   AND x.status IN ('reserved','dispatching','unknown') AND (x.notification_deadline<=now() OR x.retry_until<=now())
   AND app.b136_owned_claim(p_org,x.claim_id) IS TRUE) THEN RETURN 0; END IF;
 FOR r IN SELECT * FROM app.b033_push_reservations WHERE org_id=p_org
  AND status IN ('reserved','dispatching','unknown') AND (notification_deadline<=now() OR retry_until<=now())
  ORDER BY notification_deadline LIMIT 25 FOR UPDATE SKIP LOCKED LOOP
  -- B-120 owns expiry even when LINE is now disabled; no legacy fallback or new retry key.
  IF EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.claim_id=r.claim_id) THEN
   IF NOT EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.claim_id=r.claim_id
    AND app.b120_authorized(p_org,d.recipient_id,current_setting('app.b120_env_v2',true)='true')) THEN CONTINUE; END IF;
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now() WHERE claim_id=r.claim_id;
   PERFORM app.b120_push_fallback(r.line_channel_id,r.claim_id,p_org,r.notification_id,'line_unknown_possible_duplicate');
   v_count:=v_count+1; CONTINUE;
  END IF;
  -- B136 expiry is terminal bookkeeping only. Retain uncertain quota, never
  -- consult current outbound gates to enable a send, and never enqueue Email.
  IF app.b136_owned_claim(p_org,r.claim_id) IS TRUE THEN
   SELECT c.state,c.kind INTO v_state,v_kind FROM app.b037_rent_push_claims c WHERE c.claim_id=r.claim_id AND c.org_id=r.org_id;
   SELECT recipient_contact_id INTO v_contact FROM public.notifications WHERE id=r.notification_id AND org_id=r.org_id;
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(r.org_id,r.notification_id,v_contact,r.line_channel_id,'line','line_captured','failed',
    CASE WHEN v_state='suppressed' THEN 'line_unknown_suppressed' ELSE 'line_unknown_possible_duplicate' END,false,r.claim_id)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='failed',error=excluded.error;
   IF v_state<>'suppressed' THEN
    INSERT INTO app.b033_push_fallbacks(claim_id,org_id,notification_id,line_channel_id,reason,email_claim_id,rent_independent)
    VALUES(r.claim_id,p_org,r.notification_id,r.line_channel_id,'line_unknown_possible_duplicate',NULL,true)
    ON CONFLICT(claim_id) DO NOTHING;
   END IF;
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now(),fallback_claim_id=NULL WHERE claim_id=r.claim_id;
   v_count:=v_count+1; CONTINUE;
  END IF;
  IF app.b120_legacy_allowed(p_org) IS NOT TRUE AND app.b120_legacy_notification(p_org,r.notification_id) THEN CONTINUE; END IF;
  IF app.b033_push_enabled(p_org) IS NOT TRUE THEN CONTINUE; END IF;
  SELECT c.state,c.kind INTO v_state,v_kind FROM app.b037_rent_push_claims c WHERE c.claim_id=r.claim_id AND c.org_id=r.org_id;
  SELECT recipient_contact_id INTO v_contact FROM public.notifications WHERE id=r.notification_id AND org_id=r.org_id;
  IF v_state='suppressed' THEN
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(r.org_id,r.notification_id,v_contact,r.line_channel_id,'line','line_captured','failed','line_unknown_suppressed',false,r.claim_id)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='failed',error=excluded.error;
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now() WHERE claim_id=r.claim_id;
   v_count:=v_count+1; CONTINUE;
  END IF;
  v_existing:=CASE WHEN v_state IS NOT NULL THEN app.b037_email_owner(r.claim_id) END;
  IF v_existing IS NULL AND (v_kind IS NULL OR v_kind NOT IN ('rent_due','rent_overdue')) THEN
   v_email:=app.b028_delivery_enqueue(r.org_id,'line_notification',r.notification_id,'contact:'||v_contact::text,'email');
  ELSE v_email:=v_existing; END IF;
  INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
  VALUES(r.org_id,r.notification_id,v_contact,r.line_channel_id,'line','line_captured','failed','line_unknown_possible_duplicate',false,r.claim_id)
  ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='failed',error=excluded.error;
  IF v_existing IS NULL AND v_email IS NOT NULL THEN
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(r.org_id,r.notification_id,v_contact,'email','b028_email','queued','line_unknown_possible_duplicate',false,v_email)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
  END IF;
  -- Preserve terminal evidence even if no Email belongs to this rent occurrence.
  IF v_kind IN ('rent_due','rent_overdue') THEN
   INSERT INTO app.b033_push_fallbacks(claim_id,org_id,notification_id,line_channel_id,reason,email_claim_id,rent_independent)
   VALUES(r.claim_id,p_org,r.notification_id,r.line_channel_id,'line_unknown_possible_duplicate',v_email,true)
   ON CONFLICT(claim_id) DO NOTHING;
  END IF;
  UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,
   completed_at=now(),fallback_claim_id=v_email WHERE claim_id=r.claim_id;
  v_count:=v_count+1;
 END LOOP;
 RETURN v_count;
END $$;


CREATE OR REPLACE FUNCTION app.b028_delivery_claim(p_org uuid,p_channel text,p_limit integer,p_ttl_seconds integer)
RETURNS TABLE(attempt_id uuid,token text,source_kind text,source_id uuid,recipient_key text,attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE v_row app.b028_delivery_attempts%ROWTYPE; v_token text; v_on timestamptz;
BEGIN
  IF app.b028_delivery_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
  IF p_channel IS NULL OR p_channel NOT IN ('email','line') OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
    OR p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'Invalid delivery claim' USING ERRCODE='22023';
  END IF;
  SELECT max(t.became_on_at) INTO v_on FROM app.b028_delivery_on_transitions t WHERE t.org_id=p_org;
  IF v_on IS NOT NULL THEN
    UPDATE app.b028_delivery_attempts SET status='failed',claim_token_hash=NULL,claim_expires_at=NULL,
      failure_code='stale_admission',updated_at=clock_timestamp()
      WHERE id IN (SELECT a.id FROM app.b028_delivery_attempts a
        LEFT JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id
        WHERE a.org_id=p_org AND a.channel=p_channel AND a.source_kind='b028_event'
          AND coalesce(e.admitted_at,a.created_at)<v_on
          AND (a.status='queued' OR (a.status='claimed' AND a.claim_expires_at<=clock_timestamp()))
        FOR UPDATE OF a SKIP LOCKED);
  END IF;
  -- B-120: expired started Email is unknown, never another provider call.
  UPDATE app.b028_delivery_attempts x SET status='unknown',failure_code='b120_started_expired',
   claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
   WHERE x.org_id=p_org AND x.source_kind IN ('b120_handoff','b136_rent') AND x.status='claimed'
   AND x.claim_expires_at<=clock_timestamp() AND x.b120_provider_started_at IS NOT NULL;
  FOR v_row IN SELECT a.* FROM app.b028_delivery_attempts a
    WHERE a.org_id=p_org AND a.channel=p_channel
      AND NOT (p_channel='email' AND app.b001s3a_generic_invite_suppressed(p_org,a.source_kind,a.source_id))
      AND (a.source_kind<>'b120_handoff' OR (a.b120_provider_started_at IS NULL
       AND app.b120_authorized(p_org,a.source_id,current_setting('app.b120_env_v2',true)='true')))
      AND (a.source_kind<>'b136_rent' OR (a.channel='email' AND a.b120_provider_started_at IS NULL
       AND app.b136_email_claim_current(p_org,a.id,clock_timestamp()) IS TRUE))
      AND NOT (a.source_kind='line_notification' AND app.b120_legacy_allowed(p_org) IS NOT TRUE
       AND app.b120_legacy_notification(p_org,a.source_id))
      AND (a.status='queued' OR (a.status='claimed' AND a.claim_expires_at<=clock_timestamp()))
    ORDER BY a.created_at,a.id LIMIT p_limit FOR UPDATE OF a SKIP LOCKED
  LOOP
    IF v_row.attempt>=5 THEN
      UPDATE app.b028_delivery_attempts SET status='failed',claim_token_hash=NULL,claim_expires_at=NULL,
        failure_code='claim_expired',updated_at=clock_timestamp() WHERE id=v_row.id;
      CONTINUE;
    END IF;
    v_token:=encode(public.gen_random_bytes(32),'hex');
    UPDATE app.b028_delivery_attempts SET status='claimed',attempt=v_row.attempt+1,
      claim_token_hash=encode(public.digest(v_token,'sha256'),'hex'),
      claim_expires_at=clock_timestamp()+make_interval(secs=>p_ttl_seconds),
      provider_ref=NULL,failure_code=NULL,updated_at=clock_timestamp() WHERE id=v_row.id;
    RETURN QUERY SELECT v_row.id,v_token,v_row.source_kind,v_row.source_id,v_row.recipient_key,v_row.attempt+1;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION app.b028_delivery_complete(p_attempt uuid,p_token text,p_result text,p_provider_ref text,p_failure_code text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE v_org uuid; v_attempt integer;
BEGIN
  -- Completion has no org parameter: the service must pin its org in this transaction.
  SELECT o.id INTO v_org FROM public.organizations o
    WHERE o.id::text=nullif(current_setting('app.active_org_id',true),'');
  IF v_org IS NULL OR app.b028_delivery_enabled(v_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'Delivery unavailable' USING ERRCODE='42501';
  END IF;
  IF p_result IS NULL OR p_result NOT IN ('captured','accepted','failed','unknown') THEN
    RAISE EXCEPTION 'Invalid delivery result' USING ERRCODE='22023';
  END IF;
  SELECT a.attempt INTO v_attempt FROM app.b028_delivery_attempts a
    WHERE a.id=p_attempt AND a.org_id=v_org FOR UPDATE NOWAIT; -- row contention => 55P03 busy; other lock waits bounded by lock_timeout (55P03)
  UPDATE app.b028_delivery_attempts SET status=p_result,provider_ref=p_provider_ref,failure_code=p_failure_code,
    claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
    WHERE id=p_attempt AND org_id=v_org AND status='claimed' AND claim_expires_at>clock_timestamp()
      AND claim_token_hash=encode(public.digest(p_token,'sha256'),'hex');
  IF NOT FOUND THEN RAISE EXCEPTION 'Delivery unavailable' USING ERRCODE='42501'; END IF;
  IF p_result='failed' AND v_attempt<5 AND NOT EXISTS(SELECT 1 FROM app.b028_delivery_attempts WHERE id=p_attempt AND source_kind IN ('b120_handoff','b136_rent')) THEN -- B-120/B136 terminal
    UPDATE app.b028_delivery_attempts SET status='queued',updated_at=clock_timestamp() WHERE id=p_attempt;
  END IF;
END $$;


CREATE OR REPLACE FUNCTION app.b037_mark(p_org uuid,p_claim uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE c app.b037_rent_push_claims%ROWTYPE;
BEGIN
 IF (app.b136_owned_claim(p_org,p_claim) IS TRUE AND app.b136_line_scope(p_org,p_claim) IS NOT TRUE)
  OR (app.b136_owned_claim(p_org,p_claim) IS NOT TRUE AND app.b037_enabled(p_org) IS NOT TRUE) THEN RETURN 'disabled'; END IF;
 SELECT * INTO c FROM app.b037_rent_push_claims x WHERE x.claim_id=p_claim AND x.org_id=p_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Claim unavailable' USING ERRCODE='42501'; END IF;
 IF c.state<>'claimed' THEN RETURN c.state; END IF;
 RETURN coalesce(app.b037_resolve(p_claim),'claimed');
END $$;


CREATE OR REPLACE FUNCTION app.b037_pending(p_instant timestamptz,p_limit int DEFAULT 200) RETURNS TABLE(org_id uuid,event_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT e.org_id,e.id FROM app.b010_source_events e JOIN public.organizations o ON o.id=e.org_id
 WHERE p_instant IS NOT NULL AND p_limit BETWEEN 1 AND 200 AND o.environment='live'
  AND e.kind IN ('rent_due','rent_overdue','payment_confirmed','payment_rejected')
  AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['line_platform','line_push','notification_delivery_v2','line_rent_push']) k(key)
   WHERE NOT EXISTS(SELECT 1 FROM public.platform_settings f WHERE f.key=k.key
    AND (o.feature_flags->k.key='true'::jsonb) IS TRUE AND (f.value->'enabled'='true'::jsonb) IS TRUE
    AND (jsonb_typeof(f.value->'allowed_org_ids')='array') IS TRUE
    AND (f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) IS TRUE))
  AND CASE WHEN e.kind IN ('rent_due','rent_overdue') THEN
    EXISTS(SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name=o.timezone)
    AND e.local_date=(p_instant AT TIME ZONE (SELECT z.name FROM pg_catalog.pg_timezone_names z WHERE z.name=o.timezone))::date
   -- Bounded look-back: claims/marks are the cursor, so a missed run is caught up for 7 days.
   ELSE e.created_at>p_instant-interval '7 days' AND e.created_at<=p_instant+interval '1 day' END
  AND app.b136_owned_event(e.org_id,e.id) IS NOT TRUE
  AND NOT EXISTS(SELECT 1 FROM app.b037_rent_push_claims c WHERE c.org_id=e.org_id AND c.event_id=e.id)
  AND NOT EXISTS(SELECT 1 FROM app.b037_event_marks m WHERE m.org_id=e.org_id AND m.event_id=e.id)
 ORDER BY e.created_at,e.org_id,e.id LIMIT p_limit
$$;

CREATE OR REPLACE FUNCTION app.b037_open(p_instant timestamptz,p_limit int DEFAULT 200) RETURNS TABLE(org_id uuid,claim_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT c.org_id,c.claim_id FROM app.b037_rent_push_claims c JOIN public.organizations o ON o.id=c.org_id
 WHERE p_instant IS NOT NULL AND p_limit BETWEEN 1 AND 200 AND c.state='claimed' AND o.environment='live'
  AND app.b136_owned_claim(c.org_id,c.claim_id) IS NOT TRUE
  AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['line_platform','line_push','notification_delivery_v2','line_rent_push']) k(key)
   WHERE NOT EXISTS(SELECT 1 FROM public.platform_settings f WHERE f.key=k.key
    AND (o.feature_flags->k.key='true'::jsonb) IS TRUE AND (f.value->'enabled'='true'::jsonb) IS TRUE
    AND (jsonb_typeof(f.value->'allowed_org_ids')='array') IS TRUE
    AND (f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) IS TRUE))
 ORDER BY c.attempted_at NULLS FIRST,c.created_at,c.org_id,c.claim_id LIMIT p_limit
$$;

CREATE OR REPLACE FUNCTION app.b037_claim(p_org uuid,p_event uuid,p_instant timestamptz)
RETURNS TABLE(claim_id uuid,notification_id uuid,recipient_contact_id uuid,state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE e app.b010_source_events%ROWTYPE; v_offset int:=0; v_reason text;
BEGIN
 IF p_org IS NULL OR p_event IS NULL OR p_instant IS NULL THEN RAISE EXCEPTION 'Invalid claim' USING ERRCODE='22023'; END IF;
 IF app.b037_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
 SELECT * INTO e FROM app.b010_source_events s WHERE s.id=p_event AND s.org_id=p_org
  AND s.kind IN ('rent_due','rent_overdue','payment_confirmed','payment_rejected');
 IF NOT FOUND THEN RETURN; END IF;
 IF app.b136_owned_event(p_org,p_event) IS TRUE THEN RETURN; END IF;
 -- Committed events only: the producing transaction itself cannot claim.
 IF EXISTS(SELECT 1 FROM app.b010_source_events s WHERE s.id=p_event
   AND s.xmin=pg_catalog.xid(pg_catalog.pg_current_xact_id_if_assigned())) THEN
  RAISE EXCEPTION 'Source event not committed' USING ERRCODE='55000';
 END IF;
 -- Same order as B-010: lease, then invoice FOR UPDATE (serializes with legacy email_log claims).
 PERFORM 1 FROM public.leases l WHERE l.id=e.lease_id AND l.org_id=p_org FOR SHARE;
 IF e.invoice_id IS NOT NULL THEN PERFORM 1 FROM public.invoices i WHERE i.id=e.invoice_id AND i.org_id=p_org FOR UPDATE; END IF;
 IF e.payment_id IS NOT NULL THEN PERFORM 1 FROM public.payments p WHERE p.id=e.payment_id AND p.org_id=p_org FOR SHARE; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('b037:'||p_event::text,37));
 v_reason:=app.b037_event_reason(p_org,p_event,p_instant);
 IF v_reason='eligible' THEN
  IF e.invoice_id IS NOT NULL THEN
   SELECT e.local_date-i.due_date INTO v_offset FROM public.invoices i WHERE i.id=e.invoice_id AND i.org_id=p_org;
  END IF;
  INSERT INTO public.notifications(org_id,event_type,template_key,recipient_user_id,recipient_contact_id,lease_id,locale,
    payload,related_table,related_id,scheduled_for,dedupe_key)
  SELECT p_org,e.kind,'line.'||e.kind||'.v1',r.user_id,r.id,e.lease_id,CASE WHEN r.locale='en' THEN 'en' ELSE 'zh-TW' END,
    jsonb_build_object('source','b037','version',1,'offset',v_offset),
    CASE WHEN e.invoice_id IS NULL THEN 'payments' ELSE 'invoices' END,coalesce(e.invoice_id,e.payment_id),clock_timestamp(),
    'b037:'||p_event::text||':v1:'||r.id::text||':'||v_offset::text
  FROM (SELECT DISTINCT ct.id,ct.user_id,ct.locale FROM public.lease_parties lp
    JOIN public.contacts ct ON ct.id=lp.contact_id AND ct.org_id=lp.org_id
    WHERE lp.org_id=p_org AND lp.lease_id=e.lease_id AND lp.role IN ('primary','co_tenant')) r
  WHERE app.b037_recipient_reason(p_org,p_event,r.id)='eligible'
  ON CONFLICT (org_id,dedupe_key) DO NOTHING;
  INSERT INTO app.b037_rent_push_claims(org_id,event_id,kind,version,recipient_contact_id,reminder_offset,lease_id,notification_id)
  SELECT p_org,p_event,e.kind,1,n.recipient_contact_id,v_offset,e.lease_id,n.id FROM public.notifications n
  WHERE n.org_id=p_org AND n.dedupe_key='b037:'||p_event::text||':v1:'||n.recipient_contact_id::text||':'||v_offset::text
  ON CONFLICT DO NOTHING;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM app.b037_rent_push_claims c WHERE c.org_id=p_org AND c.event_id=p_event) THEN
  INSERT INTO app.b037_event_marks(org_id,event_id,reason)
  VALUES(p_org,p_event,CASE WHEN v_reason='eligible' THEN 'no_recipient' ELSE v_reason END) ON CONFLICT DO NOTHING;
 END IF;
 RETURN QUERY SELECT c.claim_id,c.notification_id,c.recipient_contact_id,c.state FROM app.b037_rent_push_claims c
  WHERE c.org_id=p_org AND c.event_id=p_event ORDER BY c.recipient_contact_id;
END $$;

COMMIT;
