-- B-064 (WB-4) / PLT-43, OWN-29, VEN-16, TEN-50: notification lists for owner, vendor and tenant, open = mark
-- read + destination. Add-only: no existing function, table, column, grant, policy, flag or data is changed.
--
-- (1) app.b064_center_session: a WRAPPER over the existing app.b028_center_session (its live, S3-patched body
--     is called, never copied), so listing and marking keep one predicate and one lock order. It adds the place
--     name (and, for staff, the unit label) and the organization's time zone to each row, and, ONLY on an open
--     (p_mark set, which the inner function marks read), the destination ids the landing page needs. List mode
--     returns no source ids.
-- (2) app.b064_center_vendor_account(+_enabled): the signed-in vendor's own center rows (persona vendor_job) for
--     the jobs confirmed-linked to this account in one organization (B-063's job set), behind the B-026 account
--     gate, vendor_workbench and notification_center_v2. Every authorizing row (session, contact, account, link,
--     ticket, job) is locked FOR SHARE NOWAIT and the predicate re-read on the locked rows, in list and open; a
--     mark also inserts a row whose DEFERRED constraint trigger re-checks session, link, job (including
--     expires_at) and the flags at COMMIT. Own cursor table, bound to actor + session.
-- (3) app.b064_vendor_account_orgs / _profile: the account's organization ids only (no jobs), and, after the
--     flags pass, the display name and company for the shell.
-- Every function: SECURITY DEFINER, fixed search_path, EXECUTE for service_role only (private helpers: none).
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE FUNCTION app.b064_center_session(p_org uuid,p_live uuid,p_env text,p_session uuid,p_persona text,p_role text,p_mark uuid DEFAULT NULL,p_cursor uuid DEFAULT NULL)
RETURNS TABLE(recipient_id uuid,kind text,occurred_at timestamptz,read_at timestamptz,continuation uuid,place text,unit_label text,org_timezone text,
 dest_kind text,dest_ref uuid,dest_lease uuid,dest_unit uuid,dest_room uuid,dest_property uuid,dest_month text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
#variable_conflict use_column
DECLARE r record; ev record; v_tz text; v_lease uuid; v_invoice uuid; v_payment uuid; v_ticket uuid; v_property uuid; v_unit uuid; v_room uuid;
BEGIN
 IF p_persona IS NULL OR p_persona NOT IN ('staff','tenant','owner') THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 SELECT o.timezone INTO v_tz FROM public.organizations o WHERE o.id=p_org AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone);
 FOR r IN SELECT inner_row.* FROM app.b028_center_session(p_org,p_live,p_env,p_session,p_persona,p_role,p_mark,p_cursor) AS inner_row LOOP
  recipient_id:=r.recipient_id; kind:=r.kind; occurred_at:=r.occurred_at; read_at:=r.read_at; continuation:=r.continuation;
  place:=NULL; unit_label:=NULL; org_timezone:=NULL; dest_kind:=NULL; dest_ref:=NULL; dest_lease:=NULL; dest_unit:=NULL; dest_room:=NULL; dest_property:=NULL; dest_month:=NULL;
  IF r.recipient_id IS NOT NULL THEN
   SELECT e.kind AS ekind,e.b010_event_id,e.neutral_source_id,e.ticket_id INTO ev FROM app.b028_center_recipients ent
    JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id WHERE ent.org_id=p_org AND ent.id=r.recipient_id;
   v_lease:=NULL; v_invoice:=NULL; v_payment:=NULL; v_ticket:=NULL; v_property:=NULL; v_unit:=NULL; v_room:=NULL;
   IF ev.b010_event_id IS NOT NULL THEN
    SELECT b.lease_id,b.invoice_id,b.payment_id INTO v_lease,v_invoice,v_payment FROM app.b010_source_events b WHERE b.org_id=p_org AND b.id=ev.b010_event_id;
   ELSIF ev.neutral_source_id IS NOT NULL THEN
    SELECT n.lease_id,n.invoice_id,n.payment_id INTO v_lease,v_invoice,v_payment FROM app.b017_occurrences n WHERE n.org_id=p_org AND n.id=ev.neutral_source_id;
   ELSE
    SELECT t.id,t.lease_id,t.property_id,t.unit_id,t.room_id INTO v_ticket,v_lease,v_property,v_unit,v_room FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=ev.ticket_id;
   END IF;
   IF v_ticket IS NULL AND v_lease IS NOT NULL THEN
    SELECT l.property_id,l.unit_id INTO v_property,v_unit FROM public.leases l WHERE l.org_id=p_org AND l.id=v_lease;
   END IF;
   SELECT p.name INTO place FROM public.properties p WHERE p.org_id=p_org AND p.id=v_property;
   IF p_persona='staff' AND v_unit IS NOT NULL THEN SELECT u.label INTO unit_label FROM public.units u WHERE u.org_id=p_org AND u.id=v_unit; END IF;
   org_timezone:=v_tz;
   IF p_mark IS NOT NULL THEN
    dest_lease:=v_lease; dest_property:=v_property;
    IF v_ticket IS NOT NULL THEN
     dest_kind:='repair'; dest_ref:=v_ticket; dest_unit:=v_unit; dest_room:=v_room;
    ELSIF v_invoice IS NOT NULL THEN
     dest_kind:='rent'; dest_ref:=v_invoice;
     SELECT to_char(date_trunc('month',i.period_start),'YYYY-MM') INTO dest_month FROM public.invoices i WHERE i.org_id=p_org AND i.id=v_invoice;
    ELSE
     dest_kind:='payment'; dest_ref:=v_payment;
     IF p_persona='staff' THEN
      -- The 收款 bill row of the payment's first allocation: that invoice's lease and month. No allocation → no bill
      -- row to highlight (dest_lease NULL) and the payment's own month.
      dest_lease:=NULL;
      SELECT to_char(date_trunc('month',i.period_start),'YYYY-MM'),i.lease_id INTO dest_month,dest_lease FROM public.payment_allocations pa
       JOIN public.invoices i ON i.org_id=pa.org_id AND i.id=pa.invoice_id
       WHERE pa.org_id=p_org AND pa.payment_id=v_payment AND i.period_start IS NOT NULL ORDER BY i.period_start,i.lease_id,i.id LIMIT 1;
     END IF;
     IF dest_month IS NULL THEN
      SELECT to_char(pm.paid_on,'YYYY-MM') INTO dest_month FROM public.payments pm WHERE pm.org_id=p_org AND pm.id=v_payment;
     END IF;
    END IF;
   END IF;
  END IF;
  RETURN NEXT;
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid) TO service_role;

-- Flag gates of the vendor-account center, without locks (the context takes the locks first).
CREATE FUNCTION app.b064_vendor_account_flags_on(p_org uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 SELECT coalesce(app.b026_accounts_enabled(p_org),false) AND coalesce(app.vendor_dispatch_enabled(p_org),false)
  AND EXISTS(SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='notification_center_v2'
   WHERE o.id=p_org AND o.feature_flags->'vendor_workbench'='true'::jsonb AND o.feature_flags->'notification_center_v2'='true'::jsonb
    AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))
$$;
REVOKE ALL ON FUNCTION app.b064_vendor_account_flags_on(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- B-063's job predicate for one job (20261116100000_b063_vendor_workbench.sql:37-49), read on whatever the caller locked.
CREATE FUNCTION app.b064_vendor_job_ok(p_org uuid,p_actor uuid,p_job uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 SELECT EXISTS(SELECT 1 FROM app.b026_vendor_job_accounts l
  JOIN app.b026_vendor_accounts a ON a.org_id=l.org_id AND a.contact_id=l.contact_id AND a.user_id=l.user_id
  JOIN public.contacts c ON c.org_id=a.org_id AND c.id=a.contact_id
  JOIN public.repair_vendor_jobs j ON j.id=l.job_id AND j.org_id=l.org_id AND j.vendor_contact_id=l.contact_id
  JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id AND t.assigned_vendor_contact_id=l.contact_id
  WHERE l.job_id=p_job AND l.org_id=p_org AND l.user_id=p_actor AND c.is_vendor AND c.archived_at IS NULL AND (c.user_id IS NULL OR c.user_id=p_actor)
   AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp() AND j.scope='case_collaboration' AND j.sharing_approved_at IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION app.b064_vendor_job_ok(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Account-session admission. The job token is never an account credential (B-026).
CREATE FUNCTION app.b064_vendor_account_actor(p_session_hash text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE v_actor uuid;
BEGIN
 IF p_session_hash IS NULL OR p_session_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 BEGIN
  v_actor:=app.b026_account_actor(p_session_hash); -- locks the auth_sessions row FOR SHARE NOWAIT
 EXCEPTION WHEN insufficient_privilege THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501';
 END;
 RETURN v_actor;
END $$;
REVOKE ALL ON FUNCTION app.b064_vendor_account_actor(text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.b064_vendor_account_context(p_session_hash text,p_org uuid)
RETURNS TABLE(actor_id uuid,session_id uuid) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE v_actor uuid; v_session uuid;
BEGIN
 IF p_org IS NULL THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 v_actor:=app.b064_vendor_account_actor(p_session_hash);
 SELECT s.id INTO v_session FROM public.auth_sessions s WHERE s.token_hash=p_session_hash AND s.user_id=v_actor;
 IF v_session IS NULL THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 -- S3 rule (B): a SHARE request after the session row lock is a bounded NOWAIT retry, never a queued wait.
 PERFORM app.lock_tables_nowait_retry(ARRAY['public.platform_settings']::regclass[],'SHARE');
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE NOWAIT;
 IF NOT FOUND OR NOT app.b064_vendor_account_flags_on(p_org) THEN RETURN; END IF;
 actor_id:=v_actor; session_id:=v_session; RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION app.b064_vendor_account_context(text,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE TABLE app.b064_center_cursors (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, actor_id uuid NOT NULL, session_id uuid NOT NULL,
 after_time timestamptz NOT NULL, after_id uuid NOT NULL, expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '15 minutes')
);
CREATE TABLE app.b064_vendor_account_marks (
 tx_id bigint NOT NULL, org_id uuid NOT NULL, recipient_id uuid NOT NULL, actor_id uuid NOT NULL, session_id uuid NOT NULL, job_id uuid NOT NULL,
 PRIMARY KEY(tx_id,org_id,recipient_id)
);
ALTER TABLE app.b064_center_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b064_vendor_account_marks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b064_center_cursors,app.b064_vendor_account_marks FROM PUBLIC,anon,authenticated,service_role;

-- At COMMIT: the session, the job link and job (including expiry, which no row lock can hold back) and the flags.
-- Takes no locks, so a COMMIT never fails with 55P03.
CREATE FUNCTION app.b064_vendor_account_mark_commit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.auth_sessions s JOIN auth.users u ON u.id=s.user_id WHERE s.id=NEW.session_id AND s.user_id=NEW.actor_id
     AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.email_confirmed_at IS NOT NULL)
   OR NOT app.b064_vendor_account_flags_on(NEW.org_id) OR NOT app.b064_vendor_job_ok(NEW.org_id,NEW.actor_id,NEW.job_id) THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501';
 END IF;
 DELETE FROM app.b064_vendor_account_marks WHERE tx_id=NEW.tx_id AND org_id=NEW.org_id AND recipient_id=NEW.recipient_id;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER b064_vendor_account_mark_commit AFTER INSERT ON app.b064_vendor_account_marks
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.b064_vendor_account_mark_commit();
REVOKE ALL ON FUNCTION app.b064_vendor_account_mark_commit() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.b064_center_vendor_account(p_session_hash text,p_org uuid,p_mark uuid DEFAULT NULL,p_cursor uuid DEFAULT NULL)
RETURNS TABLE(recipient_id uuid,kind text,occurred_at timestamptz,read_at timestamptz,continuation uuid,place text,unit_label text,org_timezone text,
 dest_kind text,dest_ref uuid,dest_lease uuid,dest_unit uuid,dest_room uuid,dest_property uuid,dest_month text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
#variable_conflict use_column
DECLARE ctx record; r record; v_tz text; v_read timestamptz; v_count integer:=0; v_scanned integer:=0; v_after_time timestamptz; v_after_id uuid;
 v_last_time timestamptz; v_last_id uuid; v_locked uuid[]:=ARRAY[]::uuid[]; v_ok uuid[]:=ARRAY[]::uuid[]; v_contact uuid; v_property uuid;
BEGIN
 SELECT * INTO ctx FROM app.b064_vendor_account_context(p_session_hash,p_org);
 IF ctx.actor_id IS NULL THEN RETURN; END IF;
 SELECT o.timezone INTO v_tz FROM public.organizations o WHERE o.id=p_org AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone);
 DELETE FROM app.b064_center_cursors WHERE id IN (SELECT cur.id FROM app.b064_center_cursors cur WHERE cur.expires_at<=clock_timestamp() ORDER BY cur.expires_at,cur.id LIMIT 100 FOR UPDATE SKIP LOCKED);
 IF p_cursor IS NOT NULL THEN
  SELECT cur.after_time,cur.after_id INTO v_after_time,v_after_id FROM app.b064_center_cursors cur
   WHERE cur.id=p_cursor AND cur.org_id=p_org AND cur.actor_id=ctx.actor_id AND cur.session_id=ctx.session_id AND cur.expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 END IF;
 FOR r IN SELECT ent.id AS rid,e.id AS eid,e.kind AS ekind,e.occurred_at AS happened,e.ticket_id AS tid,e.job_id AS jid
   FROM app.b028_center_recipients ent JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id
   JOIN app.b026_vendor_job_accounts l ON l.job_id=ent.job_id AND l.org_id=ent.org_id
   WHERE ent.org_id=p_org AND ent.persona='vendor_job' AND e.kind='vendor_job_assigned' AND e.job_id=ent.job_id AND e.ticket_id=ent.ticket_id
    AND l.user_id=ctx.actor_id AND (p_mark IS NULL OR ent.id=p_mark)
    AND (p_mark IS NOT NULL OR v_after_time IS NULL OR (e.occurred_at,ent.id)>(v_after_time,v_after_id))
   ORDER BY e.occurred_at,ent.id LIMIT 500
 LOOP
  v_scanned:=v_scanned+1; v_last_time:=r.happened; v_last_id:=r.rid;
  IF NOT (r.jid = ANY(v_locked)) THEN
   -- Lock every row that authorizes this job, then re-read the predicate on the locked rows. NOWAIT: a busy
   -- row is 55P03 (busy), never a queued wait, so no lock-wait edge with the B-026 mutators.
   SELECT j.vendor_contact_id INTO v_contact FROM public.repair_vendor_jobs j WHERE j.id=r.jid AND j.org_id=p_org;
   PERFORM 1 FROM public.contacts c WHERE c.id=v_contact AND c.org_id=p_org FOR SHARE NOWAIT;
   PERFORM 1 FROM app.b026_vendor_accounts a WHERE a.org_id=p_org AND a.contact_id=v_contact AND a.user_id=ctx.actor_id FOR SHARE NOWAIT;
   PERFORM 1 FROM app.b026_vendor_job_accounts l WHERE l.job_id=r.jid AND l.org_id=p_org FOR SHARE NOWAIT;
   PERFORM 1 FROM public.maintenance_tickets t WHERE t.id=r.tid AND t.org_id=p_org FOR SHARE NOWAIT;
   PERFORM 1 FROM public.repair_vendor_jobs j WHERE j.id=r.jid AND j.org_id=p_org FOR SHARE NOWAIT;
   v_locked:=array_append(v_locked,r.jid);
   IF app.b064_vendor_job_ok(p_org,ctx.actor_id,r.jid) THEN v_ok:=array_append(v_ok,r.jid); END IF;
  END IF;
  IF NOT (r.jid = ANY(v_ok)) THEN CONTINUE; END IF;
  PERFORM 1 FROM app.b028_center_events e JOIN app.b028_center_recipients ent ON ent.event_id=e.id AND ent.org_id=e.org_id
   WHERE e.id=r.eid AND ent.id=r.rid FOR SHARE OF e,ent NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
  IF p_mark IS NOT NULL THEN
   INSERT INTO app.b028_center_reads(org_id,recipient_id) VALUES(p_org,r.rid) ON CONFLICT DO NOTHING;
   INSERT INTO app.b064_vendor_account_marks(tx_id,org_id,recipient_id,actor_id,session_id,job_id)
    VALUES(txid_current(),p_org,r.rid,ctx.actor_id,ctx.session_id,r.jid) ON CONFLICT DO NOTHING;
  END IF;
  SELECT rd.read_at INTO v_read FROM app.b028_center_reads rd WHERE rd.org_id=p_org AND rd.recipient_id=r.rid;
  SELECT t.property_id INTO v_property FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=r.tid;
  recipient_id:=r.rid; kind:=r.ekind; occurred_at:=r.happened; read_at:=v_read; continuation:=NULL;
  SELECT p.name INTO place FROM public.properties p WHERE p.org_id=p_org AND p.id=v_property;
  unit_label:=NULL; org_timezone:=v_tz; dest_lease:=NULL; dest_unit:=NULL; dest_room:=NULL; dest_month:=NULL;
  IF p_mark IS NOT NULL THEN dest_kind:='repair'; dest_ref:=r.jid; dest_property:=v_property; ELSE dest_kind:=NULL; dest_ref:=NULL; dest_property:=NULL; END IF;
  RETURN NEXT;
  v_count:=v_count+1; IF v_count>=100 THEN EXIT; END IF;
 END LOOP;
 IF p_mark IS NULL AND (v_count>=100 OR v_scanned>=500) THEN
  INSERT INTO app.b064_center_cursors(org_id,actor_id,session_id,after_time,after_id) VALUES(p_org,ctx.actor_id,ctx.session_id,v_last_time,v_last_id) RETURNING id INTO continuation;
  recipient_id:=NULL; kind:=NULL; occurred_at:=NULL; read_at:=NULL; place:=NULL; unit_label:=NULL; org_timezone:=NULL;
  dest_kind:=NULL; dest_ref:=NULL; dest_lease:=NULL; dest_unit:=NULL; dest_room:=NULL; dest_property:=NULL; dest_month:=NULL;
  RETURN NEXT;
 END IF;
END $$;
REVOKE ALL ON FUNCTION app.b064_center_vendor_account(text,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b064_center_vendor_account(text,uuid,uuid,uuid) TO service_role;

CREATE FUNCTION app.b064_center_vendor_account_enabled(p_session_hash text,p_org uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
 SELECT EXISTS(SELECT 1 FROM app.b064_vendor_account_context(p_session_hash,p_org))
$$;
REVOKE ALL ON FUNCTION app.b064_center_vendor_account_enabled(text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b064_center_vendor_account_enabled(text,uuid) TO service_role;

-- The account's organization ids only: no jobs, names or history (the narrow OFF-safe admission).
CREATE FUNCTION app.b064_vendor_account_orgs(p_session_hash text) RETURNS SETOF uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE v_actor uuid;
BEGIN
 v_actor:=app.b064_vendor_account_actor(p_session_hash);
 RETURN QUERY SELECT DISTINCT a.org_id FROM app.b026_vendor_accounts a JOIN public.contacts c ON c.org_id=a.org_id AND c.id=a.contact_id
  WHERE a.user_id=v_actor AND c.is_vendor AND c.archived_at IS NULL AND (c.user_id IS NULL OR c.user_id=v_actor) AND app.b026_accounts_enabled(a.org_id)
  ORDER BY 1;
END $$;
REVOKE ALL ON FUNCTION app.b064_vendor_account_orgs(text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b064_vendor_account_orgs(text) TO service_role;

-- Shell name and company, called only after the flags passed (empty when they do not).
CREATE FUNCTION app.b064_vendor_account_profile(p_session_hash text,p_org uuid) RETURNS TABLE(name text,company text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
#variable_conflict use_column
DECLARE ctx record;
BEGIN
 SELECT * INTO ctx FROM app.b064_vendor_account_context(p_session_hash,p_org);
 IF ctx.actor_id IS NULL THEN RETURN; END IF;
 RETURN QUERY SELECT coalesce(c.display_name,'')::text,o.name::text FROM app.b026_vendor_accounts a
  JOIN public.contacts c ON c.org_id=a.org_id AND c.id=a.contact_id JOIN public.organizations o ON o.id=a.org_id
  WHERE a.org_id=p_org AND a.user_id=ctx.actor_id AND c.is_vendor AND c.archived_at IS NULL AND (c.user_id IS NULL OR c.user_id=ctx.actor_id)
  ORDER BY a.contact_id LIMIT 1;
END $$;
REVOKE ALL ON FUNCTION app.b064_vendor_account_profile(text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b064_vendor_account_profile(text,uuid) TO service_role;
COMMIT;
