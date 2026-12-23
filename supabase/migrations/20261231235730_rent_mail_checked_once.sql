-- Each waiting reminder mail is checked once.
-- The checks of a rent reminder (app.b136_tenant_current and what it asks) are expensive. Inside a query, the planner chooses
-- how often they run, and that depends on the statistics of the tables. Here the rows are found first, by plain columns;
-- then each one is checked, in order, until one may go out. Which mails go out, in which order, and to whom: as before.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $checked_once$
DECLARE p record; body text; def text;
BEGIN
 FOR p IN SELECT * FROM (VALUES
  -- Takes the next mail.
  ('app.rent_reminder_mail_claim(uuid,integer)'::regprocedure,'6f1564e9407a3c39ad07fe5315a0f995',$new$
DECLARE v_id uuid; v_token text; v_today date; w record;
BEGIN
 IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 3600 THEN
  RAISE EXCEPTION 'Invalid delivery claim' USING ERRCODE='22023'; END IF;
 IF app.rent_reminder_mail_on(p_org) IS NOT TRUE OR app.b028_delivery_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
 -- Handed to the provider but never written down: the result is unknown, and it is never sent again.
 UPDATE app.b028_delivery_attempts x SET status='unknown',failure_code='b120_started_expired',
  claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
  WHERE x.org_id=p_org AND x.source_kind='b136_rent' AND x.channel='email' AND x.status='claimed'
   AND x.claim_expires_at<=clock_timestamp() AND x.b120_provider_started_at IS NOT NULL;
 -- Taken up by a run that stopped before the hand-over: back in the queue. A reminder of an earlier day stays there.
 UPDATE app.b028_delivery_attempts x SET status='queued',claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
  WHERE x.org_id=p_org AND x.source_kind='b136_rent' AND x.channel='email' AND x.status='claimed'
   AND x.claim_expires_at<=clock_timestamp() AND x.b120_provider_started_at IS NULL;
 BEGIN
  SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date INTO v_today FROM public.organizations o WHERE o.id=p_org;
 EXCEPTION WHEN invalid_parameter_value THEN RETURN; END; -- Without a valid time zone no reminder has a day.
 -- The waiting mails in their order, by plain columns only; then one after the other until the first that may go out.
 FOR w IN SELECT a.id,a.source_id FROM app.b028_delivery_attempts a
  WHERE a.org_id=p_org AND a.source_kind='b136_rent' AND a.channel='email' AND a.suppression_reason IS NULL
   AND a.b120_provider_started_at IS NULL AND a.attempt<5
   AND a.status='queued' AND a.created_at>clock_timestamp()-interval '2 days'
  ORDER BY a.created_at,a.id LOOP
  -- A reminder counts only on its own local day. The full check says the same; this answer costs almost nothing, so what
  -- was left over yesterday doesn't slow down today's mails.
  CONTINUE WHEN (SELECT e.local_date FROM app.b136_rent_admissions s JOIN app.b010_source_events e ON e.org_id=s.org_id AND e.id=s.event_id
   WHERE s.org_id=p_org AND s.id=w.source_id) IS DISTINCT FROM v_today;
  CONTINUE WHEN app.b136_email_claim_current(p_org,w.id,clock_timestamp()) IS NOT TRUE;
  -- Another run may have taken it since: then the next one.
  SELECT a.id INTO v_id FROM app.b028_delivery_attempts a
   WHERE a.id=w.id AND a.org_id=p_org AND a.source_kind='b136_rent' AND a.channel='email' AND a.suppression_reason IS NULL
    AND a.b120_provider_started_at IS NULL AND a.attempt<5 AND a.status='queued' FOR UPDATE SKIP LOCKED;
  EXIT WHEN v_id IS NOT NULL;
 END LOOP;
 IF v_id IS NULL THEN RETURN; END IF;
 v_token:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
 RETURN QUERY UPDATE app.b028_delivery_attempts x SET status='claimed',attempt=x.attempt+1,
  claim_token_hash=encode(sha256(convert_to(v_token,'UTF8')),'hex'),
  claim_expires_at=clock_timestamp()+make_interval(secs=>p_ttl_seconds),
  provider_ref=NULL,failure_code=NULL,updated_at=clock_timestamp()
  WHERE x.id=v_id RETURNING x.id,v_token,x.source_kind,x.source_id,x.recipient_key,x.attempt;
END $new$),
  -- May this one mail still go out? Asked when it is taken and again right before it is sent.
  ('app.b136_email_claim_current(uuid,uuid,timestamptz)'::regprocedure,'7704cbdd1bdad6d34424a274cd4512c4',$new$
 -- The check stands in the select list, so it runs for the one row that was found and for no other.
 SELECT coalesce((SELECT app.b136_admission_current(p_org,a.id,p_instant) FROM app.b028_delivery_attempts d
  JOIN app.b136_rent_admissions a ON a.org_id=d.org_id AND a.id=d.source_id
  JOIN public.contacts c ON c.org_id=a.org_id AND c.id=a.contact_id
  WHERE d.org_id=p_org AND d.id=p_attempt AND d.source_kind='b136_rent' AND d.channel='email'
   AND d.recipient_key='tenant:'||a.contact_id::text AND a.email_planned
   AND nullif(btrim(c.email::text),'') IS NOT NULL),false);
$new$),
  -- Plans one bill: a row for each tenant of its lease.
  ('app.b136_admit_rent(uuid,uuid,timestamptz)'::regprocedure,'e80bd65365fd0548adcc12c316163a5f',$new$
DECLARE e app.b010_source_events%ROWTYPE;
BEGIN
 IF app.b120_brand(p_org,current_setting('app.b120_env_v2',true)='true') IS NOT TRUE THEN RETURN false; END IF;
 SELECT * INTO e FROM app.b010_source_events x WHERE x.org_id=p_org AND x.id=p_event
  AND x.kind IN ('rent_due','rent_overdue') AND x.xmin=pg_catalog.xid(pg_catalog.pg_current_xact_id_if_assigned());
 IF NOT FOUND THEN RETURN false; END IF;
 -- Source ownership survives opt-out, no contact, disallowed offset, flags
 -- and brand rollback. This marker alone admits no delivery.
 INSERT INTO app.b136_rent_event_owners(org_id,event_id) VALUES(p_org,p_event) ON CONFLICT DO NOTHING;
 IF app.b136_v3_enabled(p_org) IS NOT TRUE AND NOT app.rent_reminder_mail_on(p_org) THEN RETURN true; END IF;
 INSERT INTO app.b136_rent_admissions(org_id,event_id,invoice_id,kind,contact_id,principal_id,line_bound,line_planned,email_planned,suppression_reason)
 SELECT p_org,e.id,e.invoice_id,e.kind,c.id,c.user_id,app.b136_line_bound(p_org,c.id,c.user_id),
  (app.b136_v3_enabled(p_org) IS TRUE AND app.b136_line_available(p_org,c.id,c.user_id)),nullif(btrim(c.email::text),'') IS NOT NULL,
  CASE WHEN NOT app.b120_category_allowed(p_org,'tenant',c.id,'handoff_action') THEN 'suppressed_by_preference' END
 FROM (SELECT c.id,c.user_id,c.email,lp.role
 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
 WHERE lp.org_id=p_org AND lp.lease_id=e.lease_id AND lp.role IN ('primary','co_tenant')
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
 -- OFFSET 0 keeps the two steps apart: first the tenants of this lease, then the check of each of them.
 OFFSET 0) c
 WHERE app.b136_tenant_current(p_org,e.id,c.id,c.user_id,p_instant) IS TRUE
 ORDER BY (c.role='primary') DESC,c.id
 ON CONFLICT DO NOTHING;
 -- One independently admitted Email attempt per recipient; the local B010 capture
 -- remains evidence only and does not contact a provider.
 PERFORM app.b028_attempt_insert(p_org,'b136_rent',a.id,'tenant:'||a.contact_id::text,'email')
 FROM app.b136_rent_admissions a WHERE a.org_id=p_org AND a.event_id=p_event AND a.email_planned AND a.suppression_reason IS NULL;
 RETURN true;
END $new$)) AS t(fn,before,after) LOOP
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=p.fn;
  IF md5(body)<>p.before THEN RAISE EXCEPTION 'reminder mail check: % changed',p.fn USING ERRCODE='23514'; END IF;
  -- Only the body changes: owner, grants, SECURITY DEFINER and settings stay.
  def:=pg_get_functiondef(p.fn);
  EXECUTE replace(def,body,p.after);
 END LOOP;
END $checked_once$;

COMMIT;
