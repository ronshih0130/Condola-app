-- PLT-55 and PLT-74-AC7: two new lines in the bell, never LINE or Email.
-- 1. owner_payment_reported: the owner who collects the rent sees that a tenant reported a payment, for every kind of bill. One line
--    at the report; a corrected report keeps it, with the new amount. It is written and shown only while the owner's payment page is
--    open for the company (app.b062_ready) and only to the owner who still collects this rent. It doesn't look at the owner's LINE or
--    Email switches, nor at the switch of the LINE reminder. When the report is confirmed, rejected or withdrawn it asks for nothing.
-- 2. owner_joined: staff who may invite an owner see that the owner has joined, like tenant_joined. Independent of 1.
-- Five functions gain exactly the places below (both texts are checked by hash) and three checks gain the two kinds.
-- app.b028_center_session isn't changed. Table data and settings stay as they are.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $checks$
DECLARE c record; def text;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('app.b120_handoff_events'::regclass, 'b120_handoff_events_kind_check', $o$'visit_agreed_in_slots'::text]$o$, $n$'visit_agreed_in_slots'::text, 'owner_payment_reported'::text, 'owner_joined'::text]$n$),
    ('app.b028_center_events'::regclass, 'b028_center_events_kind_check', $o$'lease_terms_corrected'::text]$o$, $n$'lease_terms_corrected'::text, 'owner_payment_reported'::text, 'owner_joined'::text]$n$),
    ('app.b028_center_events'::regclass, 'b017_center_exact_source', $o$'report_version_recorded'::text]$o$, $n$'report_version_recorded'::text, 'owner_payment_reported'::text, 'owner_joined'::text]$n$)
  ) AS x(tbl, name, old, new) LOOP
    SELECT pg_get_constraintdef(oid) INTO STRICT def FROM pg_catalog.pg_constraint WHERE conrelid = c.tbl AND conname = c.name AND convalidated;
    CONTINUE WHEN position('owner_payment_reported' IN def)>0 AND position('owner_joined' IN def)>0; -- applied again after the undo
    IF length(def) - length(replace(def, c.old, '')) <> length(c.old) THEN RAISE EXCEPTION 'owner bell lines: % changed', c.name; END IF;
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s', c.tbl, c.name, c.name, replace(def, c.old, c.new));
  END LOOP;
END $checks$;

-- The report as it stands: a correction replaces the payment by a new one.
CREATE FUNCTION app.owner_payment_notice_payment(p_org uuid, p_payment uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH RECURSIVE report AS (
    SELECT p.id, 0 AS corrections FROM public.payments p WHERE p.org_id=p_org AND p.id=p_payment
    UNION ALL
    SELECT n.id, r.corrections+1 FROM report r JOIN public.payments n ON n.replaces_payment_id=r.id AND n.org_id=p_org WHERE r.corrections<1000)
  SELECT id FROM report ORDER BY corrections DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.owner_payment_notice_payment(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Who may see the line, judged at every read: the rule of app.owner_payment_reminder_recipient, for a finished report too.
CREATE FUNCTION app.owner_payment_notice_current(p_org uuid, p_payment uuid, p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT app.b062_ready(p_org) IS TRUE AND EXISTS (SELECT 1 FROM public.payments p
    JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id AND l.property_id=p.property_id
    JOIN public.properties pr ON pr.org_id=p.org_id AND pr.id=p.property_id AND pr.archived_at IS NULL
    JOIN public.organizations o ON o.id=p.org_id
    CROSS JOIN LATERAL app.m176_lease_collector(p.org_id,p.lease_id) lc
    JOIN public.contacts c ON c.org_id=p.org_id AND c.id=lc.owner_contact_id AND c.is_owner AND c.archived_at IS NULL
    WHERE p.org_id=p_org AND p.id=app.owner_payment_notice_payment(p_org,p_payment) AND p.source='tenant_portal'
      AND NOT p.is_deposit AND lc.collector='owner' AND c.id=p_contact
      AND EXISTS (SELECT 1 FROM public.property_owners po WHERE po.org_id=p.org_id
        AND po.property_id=p.property_id AND po.owner_contact_id=c.id
        AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date
        AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date)))
$$;
REVOKE ALL ON FUNCTION app.owner_payment_notice_current(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- What the line says, only for the signed-in owner's own lines: whether the report still waits, its amount, and the bills it is for.
-- A payment that was confirmed has its bills. One that waits is for the oldest open bills, in the order of the payment page.
-- One that was refused or withdrawn is for the bills that were open until then: what came in later is counted back.
-- No bills in the answer when they can't be told: a bill without a period, or an amount above everything that is open.
CREATE FUNCTION app.owner_payment_notice_content(p_org uuid, p_recipients uuid[])
RETURNS TABLE(recipient_id uuid, waiting boolean, amount_minor text, currency text, bills jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT r.id, p.status='submitted', p.amount_minor::text, btrim(p.currency::text), coalesce(b.bills,'[]'::jsonb)
  FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
  JOIN app.b120_handoff_events h ON h.org_id=e.org_id AND h.id=e.b120_event_id AND h.kind='owner_payment_reported'
  JOIN public.payments p ON p.org_id=h.org_id AND p.id=app.owner_payment_notice_payment(h.org_id,h.source_id)
  CROSS JOIN LATERAL (
    WITH finished AS (SELECT CASE WHEN p.status<>'submitted' THEN coalesce(p.tenant_changed_at,p.updated_at) END AS at),
    open_bills AS (
      SELECT i.id, i.period_start, i.due_date, i.created_at, i.balance_minor+coalesce((SELECT sum(a.amount_minor) FROM public.payment_allocations a
          WHERE a.org_id=i.org_id AND a.invoice_id=i.id AND a.created_at>f.at),0) AS due
      FROM public.invoices i CROSS JOIN finished f WHERE i.org_id=p.org_id AND i.lease_id=p.lease_id
        AND i.status IN ('open','partially_paid','paid') AND (f.at IS NULL OR i.created_at<=f.at)),
    planned AS (
      SELECT o.id, o.period_start, sum(o.due) OVER () AS total,
        coalesce(sum(o.due) OVER (ORDER BY o.due_date,o.period_start,o.created_at,o.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS earlier
      FROM open_bills o WHERE o.due>0),
    paid AS (
      SELECT i.id, i.period_start FROM public.payment_allocations a JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
      WHERE p.status IN ('confirmed','reversed') AND a.org_id=p.org_id AND a.payment_id=p.id
      UNION ALL
      SELECT n.id, n.period_start FROM planned n WHERE p.status NOT IN ('confirmed','reversed') AND n.earlier<p.amount_minor AND n.total>=p.amount_minor)
    SELECT CASE WHEN bool_and(x.period_start IS NOT NULL) THEN jsonb_agg(jsonb_build_object('month',to_char(x.period_start,'YYYY-MM'),
      'lines',(SELECT coalesce(jsonb_agg(jsonb_build_object('chargeType',il.charge_type,'amountMinor',il.amount_minor::text) ORDER BY il.line_no),'[]'::jsonb)
        FROM public.invoice_lines il WHERE il.org_id=p.org_id AND il.invoice_id=x.id)) ORDER BY x.period_start,x.id) END AS bills
    FROM paid x) b
  WHERE r.org_id=p_org AND cardinality(p_recipients)<=100 AND r.id=ANY(p_recipients) AND r.persona='owner' AND r.principal_user_id=auth.uid()
    AND app.owner_payment_notice_current(h.org_id,h.source_id,r.contact_id)
$$;
REVOKE ALL ON FUNCTION app.owner_payment_notice_content(uuid,uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.owner_payment_notice_content(uuid,uuid[]) TO service_role;

DO $patch$
DECLARE p record; body text;
BEGIN
  FOR p IN SELECT * FROM (VALUES
    ('app.b120_source_hook()', 'f2b19758e94c6bd9314539b7247e88f3'),
    ('app.b120_emit(uuid,text,uuid,boolean)', '6b53a711d3490e5624c01638f7f06ca3'),
    ('app.b120_recipient_current(uuid,uuid,boolean,boolean)', '8a5990937105ac6111264d997d79c8ac'),
    ('app.b120_bell_content(uuid,uuid[],text)', '4115d7d8450358ec32e4f5893f494233'),
    ('app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', 'b83b8c0abcef2187895a41e66f6cdff2')
  ) AS x(sig, hash) LOOP
    IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid = p.sig::regprocedure) IS DISTINCT FROM p.hash THEN
      RAISE EXCEPTION 'owner bell lines: % changed', p.sig; END IF;
  END LOOP;
  FOR p IN SELECT * FROM (VALUES
    (1, 'app.b120_source_hook()', $o$  IF TG_TABLE_NAME='payments' THEN
   IF (NEW.status='confirmed'$o$, $n$  IF TG_TABLE_NAME='payments' THEN
   -- PLT-55: one line for the owner who collects this rent, at the report. A corrected report keeps the line it has.
   IF TG_OP='INSERT' AND NEW.status='submitted' AND NEW.source='tenant_portal' AND NEW.replaces_payment_id IS NULL THEN
    PERFORM app.b120_emit(NEW.org_id,'owner_payment_reported',NEW.id,current_setting('app.b120_env_v2',true)='true'); END IF;
   IF (NEW.status='confirmed'$n$),
    (2, 'app.b120_emit(uuid,text,uuid,boolean)', $o$ ELSIF p_source='handover_versions' THEN
$o$, $n$ ELSIF p_source='owner_payment_reported' THEN
  -- PLT-55: only while the owner's own payment page is open to them, and only for an owner who has joined.
  IF app.b062_ready(p_org) IS NOT TRUE THEN RETURN NULL; END IF;
  contact:=app.owner_payment_reminder_recipient(p_org,p_id);
  IF contact IS NULL OR app.b033_contact_user(p_org,contact,'owner') IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO s FROM public.payments WHERE org_id=p_org AND id=p_id;
  p_source:='payments';k:='owner_payment_reported';l:=s.lease_id;actor:=s.submitted_by;persona:='owner';
 ELSIF p_source='handover_versions' THEN
$n$),
    (3, 'app.b120_emit(uuid,text,uuid,boolean)', $o$WHERE org_id=p_org AND id=p_id AND kind='tenant' AND status='accepted';$o$, $n$WHERE org_id=p_org AND id=p_id AND kind IN ('tenant','owner') AND status='accepted';$n$),
    (4, 'app.b120_emit(uuid,text,uuid,boolean)', $o$  k:='tenant_joined';actor:=s.accepted_by;$o$, $n$  k:=CASE s.kind WHEN 'owner' THEN 'owner_joined' ELSE 'tenant_joined' END;actor:=s.accepted_by;$n$),
    (5, 'app.b120_emit(uuid,text,uuid,boolean)', $o$  AND k<>'report_version_recorded'; -- J7 step 5: bell-only, never LINE or Email (not a PLT-55-AC1 row)$o$, $n$  AND k NOT IN ('report_version_recorded','owner_payment_reported','owner_joined'); -- J7 step 5: bell-only, never LINE or Email (not a PLT-55-AC1 row)$n$),
    (6, 'app.b120_recipient_current(uuid,uuid,boolean,boolean)', $o$CASE WHEN e.kind='tenant_joined' THEN 'leases.edit'$o$, $n$CASE WHEN e.kind IN ('tenant_joined','owner_joined') THEN 'leases.edit'$n$),
    (7, 'app.b120_recipient_current(uuid,uuid,boolean,boolean)', $o$ ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
$o$, $n$ ELSIF e.kind='owner_payment_reported' THEN
  -- PLT-55: the owner's page is open, and this owner still collects the rent of the property they own.
  RETURN NOT p_outbound AND r.persona='owner' AND r.principal_id IS NOT NULL AND app.owner_payment_notice_current(p_org,e.source_id,r.contact_id);
 ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
$n$),
    (8, 'app.b120_recipient_current(uuid,uuid,boolean,boolean)', $o$ ELSIF e.kind='tenant_joined' THEN
$o$, $n$ ELSIF e.kind IN ('tenant_joined','owner_joined') THEN
$n$),
    (9, 'app.b120_bell_content(uuid,uuid[],text)', $o$  ELSIF e.kind='vendor_time_confirmed' THEN
$o$, $n$  ELSIF e.kind='owner_joined' THEN
   SELECT jsonb_build_object('owner',c.display_name) INTO vars FROM public.invitations i JOIN public.contacts c
    ON c.org_id=i.org_id AND c.id=i.contact_id WHERE i.org_id=p_org AND i.id=e.source_id;
  ELSIF e.kind='vendor_time_confirmed' THEN
$n$),
    (10, 'app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', $o$THEN he.source_id END
$o$, $n$THEN he.source_id
     WHEN he.kind='owner_payment_reported' THEN app.owner_payment_notice_payment(p_org,he.source_id) END
$n$),
    (11, 'app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', $o$    ELSIF v_ticket IS NOT NULL THEN
     dest_kind:='repair';$o$, $n$    ELSIF ev.ekind='owner_joined' THEN
     dest_kind:='owner';
     SELECT i.contact_id INTO dest_ref FROM app.b120_handoff_events he JOIN public.invitations i ON i.org_id=he.org_id AND i.id=he.source_id
      WHERE he.org_id=p_org AND he.id=ev.b120_event_id;
    ELSIF ev.ekind='owner_payment_reported' THEN
     -- The owner's page for this payment while it waits. A finished one has nothing to confirm, so it opens their home page.
     IF EXISTS(SELECT 1 FROM public.payments pm WHERE pm.org_id=p_org AND pm.id=v_payment AND pm.status='submitted') THEN
      dest_kind:='payment'; dest_ref:=v_payment;
     ELSE dest_kind:='home'; dest_ref:=v_property; END IF;
    ELSIF v_ticket IS NOT NULL THEN
     dest_kind:='repair';$n$)
  ) AS x(n, sig, old, new) ORDER BY n LOOP
    body := pg_get_functiondef(p.sig::regprocedure);
    IF length(body) - length(replace(body, p.old, '')) <> length(p.old) THEN RAISE EXCEPTION 'owner bell lines: % (%)', p.sig, p.n; END IF;
    EXECUTE replace(body, p.old, p.new);
  END LOOP;
  FOR p IN SELECT * FROM (VALUES
    ('app.b120_source_hook()', '06381979c09642235d333cfcdb51b24c'),
    ('app.b120_emit(uuid,text,uuid,boolean)', 'e6615025c414c59621bd11d4d075c332'),
    ('app.b120_recipient_current(uuid,uuid,boolean,boolean)', '1e0d21d511f90dcdb1752b9d842c7bc5'),
    ('app.b120_bell_content(uuid,uuid[],text)', 'e1c47d51369c3a4ace64de2f03f51ba6'),
    ('app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', '3e61270ebc782f9a649243823afff350')
  ) AS x(sig, hash) LOOP
    IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid = p.sig::regprocedure) IS DISTINCT FROM p.hash THEN
      RAISE EXCEPTION 'owner bell lines: the new text of % differs', p.sig; END IF;
  END LOOP;
END $patch$;
COMMIT;
