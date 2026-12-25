-- PLT-55 / PLT-74-AC7 undo: the five functions get their former texts back, so neither line is written, listed or opened any more.
-- Run as migration owner. The app may stay. Lines that were written are kept (these tables take no deletes), so the three checks
-- keep the two kinds; without a function that knows them, such a line is not shown to anyone.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $undo$
DECLARE p record; body text;
BEGIN
  FOR p IN SELECT * FROM (VALUES
    ('app.b120_source_hook()', '06381979c09642235d333cfcdb51b24c'),
    ('app.b120_emit(uuid,text,uuid,boolean)', 'e6615025c414c59621bd11d4d075c332'),
    ('app.b120_recipient_current(uuid,uuid,boolean,boolean)', '1e0d21d511f90dcdb1752b9d842c7bc5'),
    ('app.b120_bell_content(uuid,uuid[],text)', 'e1c47d51369c3a4ace64de2f03f51ba6'),
    ('app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', '3e61270ebc782f9a649243823afff350')
  ) AS x(sig, hash) LOOP
    IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid = p.sig::regprocedure) IS DISTINCT FROM p.hash THEN
      RAISE EXCEPTION 'owner bell lines undo: % changed', p.sig; END IF;
  END LOOP;
  FOR p IN SELECT * FROM (VALUES
    (1, 'app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', $o$    ELSIF ev.ekind='owner_joined' THEN
     dest_kind:='owner';
     SELECT i.contact_id INTO dest_ref FROM app.b120_handoff_events he JOIN public.invitations i ON i.org_id=he.org_id AND i.id=he.source_id
      WHERE he.org_id=p_org AND he.id=ev.b120_event_id;
    ELSIF ev.ekind='owner_payment_reported' THEN
     -- The owner's page for this payment while it waits. A finished one has nothing to confirm, so it opens their home page.
     IF EXISTS(SELECT 1 FROM public.payments pm WHERE pm.org_id=p_org AND pm.id=v_payment AND pm.status='submitted') THEN
      dest_kind:='payment'; dest_ref:=v_payment;
     ELSE dest_kind:='home'; dest_ref:=v_property; END IF;
    ELSIF v_ticket IS NOT NULL THEN
     dest_kind:='repair';$o$, $n$    ELSIF v_ticket IS NOT NULL THEN
     dest_kind:='repair';$n$),
    (2, 'app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', $o$THEN he.source_id
     WHEN he.kind='owner_payment_reported' THEN app.owner_payment_notice_payment(p_org,he.source_id) END
$o$, $n$THEN he.source_id END
$n$),
    (3, 'app.b120_bell_content(uuid,uuid[],text)', $o$  ELSIF e.kind='owner_joined' THEN
   SELECT jsonb_build_object('owner',c.display_name) INTO vars FROM public.invitations i JOIN public.contacts c
    ON c.org_id=i.org_id AND c.id=i.contact_id WHERE i.org_id=p_org AND i.id=e.source_id;
  ELSIF e.kind='vendor_time_confirmed' THEN
$o$, $n$  ELSIF e.kind='vendor_time_confirmed' THEN
$n$),
    (4, 'app.b120_recipient_current(uuid,uuid,boolean,boolean)', $o$ ELSIF e.kind IN ('tenant_joined','owner_joined') THEN
$o$, $n$ ELSIF e.kind='tenant_joined' THEN
$n$),
    (5, 'app.b120_recipient_current(uuid,uuid,boolean,boolean)', $o$ ELSIF e.kind='owner_payment_reported' THEN
  -- PLT-55: the owner's page is open, and this owner still collects the rent of the property they own.
  RETURN NOT p_outbound AND r.persona='owner' AND r.principal_id IS NOT NULL AND app.owner_payment_notice_current(p_org,e.source_id,r.contact_id);
 ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
$o$, $n$ ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
$n$),
    (6, 'app.b120_recipient_current(uuid,uuid,boolean,boolean)', $o$CASE WHEN e.kind IN ('tenant_joined','owner_joined') THEN 'leases.edit'$o$, $n$CASE WHEN e.kind='tenant_joined' THEN 'leases.edit'$n$),
    (7, 'app.b120_emit(uuid,text,uuid,boolean)', $o$  AND k NOT IN ('report_version_recorded','owner_payment_reported','owner_joined'); -- J7 step 5: bell-only, never LINE or Email (not a PLT-55-AC1 row)$o$, $n$  AND k<>'report_version_recorded'; -- J7 step 5: bell-only, never LINE or Email (not a PLT-55-AC1 row)$n$),
    (8, 'app.b120_emit(uuid,text,uuid,boolean)', $o$  k:=CASE s.kind WHEN 'owner' THEN 'owner_joined' ELSE 'tenant_joined' END;actor:=s.accepted_by;$o$, $n$  k:='tenant_joined';actor:=s.accepted_by;$n$),
    (9, 'app.b120_emit(uuid,text,uuid,boolean)', $o$WHERE org_id=p_org AND id=p_id AND kind IN ('tenant','owner') AND status='accepted';$o$, $n$WHERE org_id=p_org AND id=p_id AND kind='tenant' AND status='accepted';$n$),
    (10, 'app.b120_emit(uuid,text,uuid,boolean)', $o$ ELSIF p_source='owner_payment_reported' THEN
  -- PLT-55: only while the owner's own payment page is open to them, and only for an owner who has joined.
  IF app.b062_ready(p_org) IS NOT TRUE THEN RETURN NULL; END IF;
  contact:=app.owner_payment_reminder_recipient(p_org,p_id);
  IF contact IS NULL OR app.b033_contact_user(p_org,contact,'owner') IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO s FROM public.payments WHERE org_id=p_org AND id=p_id;
  p_source:='payments';k:='owner_payment_reported';l:=s.lease_id;actor:=s.submitted_by;persona:='owner';
 ELSIF p_source='handover_versions' THEN
$o$, $n$ ELSIF p_source='handover_versions' THEN
$n$),
    (11, 'app.b120_source_hook()', $o$  IF TG_TABLE_NAME='payments' THEN
   -- PLT-55: one line for the owner who collects this rent, at the report. A corrected report keeps the line it has.
   IF TG_OP='INSERT' AND NEW.status='submitted' AND NEW.source='tenant_portal' AND NEW.replaces_payment_id IS NULL THEN
    PERFORM app.b120_emit(NEW.org_id,'owner_payment_reported',NEW.id,current_setting('app.b120_env_v2',true)='true'); END IF;
   IF (NEW.status='confirmed'$o$, $n$  IF TG_TABLE_NAME='payments' THEN
   IF (NEW.status='confirmed'$n$)
  ) AS x(n, sig, old, new) ORDER BY n LOOP
    body := pg_get_functiondef(p.sig::regprocedure);
    IF length(body) - length(replace(body, p.old, '')) <> length(p.old) THEN RAISE EXCEPTION 'owner bell lines undo: % (%)', p.sig, p.n; END IF;
    EXECUTE replace(body, p.old, p.new);
  END LOOP;
  FOR p IN SELECT * FROM (VALUES
    ('app.b120_source_hook()', 'f2b19758e94c6bd9314539b7247e88f3'),
    ('app.b120_emit(uuid,text,uuid,boolean)', '6b53a711d3490e5624c01638f7f06ca3'),
    ('app.b120_recipient_current(uuid,uuid,boolean,boolean)', '8a5990937105ac6111264d997d79c8ac'),
    ('app.b120_bell_content(uuid,uuid[],text)', '4115d7d8450358ec32e4f5893f494233'),
    ('app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', 'b83b8c0abcef2187895a41e66f6cdff2')
  ) AS x(sig, hash) LOOP
    IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid = p.sig::regprocedure) IS DISTINCT FROM p.hash THEN
      RAISE EXCEPTION 'owner bell lines undo: the new text of % differs', p.sig; END IF;
  END LOOP;
END $undo$;
DROP FUNCTION app.owner_payment_notice_content(uuid,uuid[]);
DROP FUNCTION app.owner_payment_notice_current(uuid,uuid,uuid);
DROP FUNCTION app.owner_payment_notice_payment(uuid,uuid);
COMMIT;
