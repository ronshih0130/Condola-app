-- VEN-33 undo: the shared functions get their former texts back. No vendor is offered a connection or gets the notice in the bell, and a
-- cancelled connection blocks again as an ended one did before. The check of the company's vendor_link before sending goes too, so
-- turn line_dispatch_push off first. Run as migration owner, after an app without VEN-33 is live.
-- The table, the columns, the lists and the new functions stay: connections and notices that were written are kept.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $undo$
DECLARE p record; body text;
BEGIN
  FOR p IN SELECT * FROM (VALUES
    (1, 'app.line_now_staff_note(uuid,text,uuid[])', $o$WHEN p_source IN ('visit','question','confirmed') THEN$o$, $n$WHEN p_source IN ('visit','question') THEN$n$),
    (2, 'app.line_now_staff_note(uuid,text,uuid[])', $o$WHEN 'question' THEN ARRAY['visit_proposed'] WHEN 'confirmed' THEN ARRAY['vendor_time_confirmed']$o$, $n$WHEN 'question' THEN ARRAY['visit_proposed']$n$),
    (3, 'app.line_now_gone(uuid)', $o$ ELSE c.user_id END) AND NOT (h.persona='vendor' AND app.ven33_person_cancelled(h.org_id,h.contact_id,h.principal_id)) THEN RETURN true; END IF;$o$, $n$ ELSE c.user_id END) THEN RETURN true; END IF;$n$),
    (4, 'app.b120_recipient_current(uuid,uuid,boolean,boolean)', $o$ IF p_outbound AND r.persona='vendor' AND NOT app.ven33_links_open(p_org) THEN RETURN false; END IF;
 IF e.actor_id IS NOT NULL AND r.principal_id=e.actor_id THEN RETURN false; END IF;
$o$, $n$ IF e.actor_id IS NOT NULL AND r.principal_id=e.actor_id THEN RETURN false; END IF;
$n$),
    (5, 'app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', $o$   ELSIF ev.ven33_notice_id IS NOT NULL THEN
    -- The vendor's page. It belongs to no property.
    org_timezone:=v_tz;
    IF p_mark IS NOT NULL THEN dest_kind:='vendor'; SELECT x.contact_id INTO dest_ref FROM app.ven33_connections x WHERE x.org_id=p_org AND x.id=ev.ven33_notice_id; END IF;
    RETURN NEXT; CONTINUE;
   ELSIF ev.b120_event_id IS NOT NULL THEN
$o$, $n$   ELSIF ev.b120_event_id IS NOT NULL THEN
$n$),
    (6, 'app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', $o$e.b120_event_id,e.ven33_notice_id,e.m176_selection_id$o$, $n$e.b120_event_id,e.m176_selection_id$n$),
    (7, 'app.b028_center_mark_commit()', $o$ ELSIF EXISTS(SELECT 1 FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
     WHERE r.org_id=NEW.org_id AND r.id=NEW.recipient_id AND e.ven33_notice_id IS NOT NULL
       AND (NEW.persona<>'staff' OR r.principal_user_id IS DISTINCT FROM NEW.actor_id
         OR NOT app.ven33_notice_current(NEW.org_id,e.ven33_notice_id,NEW.actor_id))) THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501';
 ELSIF NEW.persona='owner' AND NOT EXISTS (SELECT 1 FROM public.organizations o $o$, $n$ ELSIF NEW.persona='owner' AND NOT EXISTS (SELECT 1 FROM public.organizations o $n$),
    (8, 'app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', $o$  ELSIF r.ven33_notice_id IS NOT NULL THEN
   IF p_persona<>'staff' OR NOT app.ven33_notice_current(p_org,r.ven33_notice_id,v_actor)
     OR NOT EXISTS(SELECT 1 FROM public.org_members m WHERE m.id=r.member_id AND m.user_id=v_actor AND m.role::text=p_role) THEN CONTINUE; END IF;
  ELSIF r.b120_event_id IS NOT NULL THEN
$o$, $n$  ELSIF r.b120_event_id IS NOT NULL THEN
$n$),
    (9, 'app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', $o$e.b120_event_id,e.ven33_notice_id,e.m176_selection_id,$o$, $n$e.b120_event_id,e.m176_selection_id,$n$),
    (10, 'app.b028_center_recipient_valid()', $o$ IF e.ven33_notice_id IS NOT NULL THEN
  IF NEW.persona<>'staff' OR NEW.b120_recipient_id IS NOT NULL
    OR NOT app.ven33_notice_current(NEW.org_id,e.ven33_notice_id,NEW.principal_user_id)
    OR NOT EXISTS(SELECT 1 FROM public.org_members m JOIN public.organizations o ON o.id=NEW.org_id
      WHERE m.id=NEW.member_id AND m.user_id=NEW.principal_user_id AND m.org_id=coalesce(o.live_org_id,o.id) AND m.status='active')
    OR NOT EXISTS(SELECT 1 FROM app.ven33_connections x WHERE x.org_id=e.org_id AND x.id=e.ven33_notice_id AND x.created_tx_id=txid_current()) THEN
    RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF e.m176_selection_id IS NOT NULL THEN
$o$, $n$ IF e.m176_selection_id IS NOT NULL THEN
$n$),
    (11, 'app.b028_center_source_valid()', $o$ IF NEW.ven33_notice_id IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM app.ven33_connections x WHERE x.org_id=NEW.org_id AND x.id=NEW.ven33_notice_id
      AND x.connected_at=NEW.occurred_at AND x.created_tx_id=txid_current()) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514'; END IF;
  RETURN NULL;
 END IF;
 IF NEW.m176_selection_id IS NOT NULL THEN
$o$, $n$ IF NEW.m176_selection_id IS NOT NULL THEN
$n$),
    (12, 'app.b063_vendor_workbench(text,uuid)', $o$(o.feature_flags->'vendor_workbench'='true'::jsonb OR app.ven33_messages_on(o.id))$o$, $n$o.feature_flags->'vendor_workbench'='true'::jsonb$n$),
    (13, 'app.b064_vendor_account_flags_on(uuid)', $o$(o.feature_flags->'vendor_workbench'='true'::jsonb OR app.ven33_messages_on(o.id)) AND$o$, $n$o.feature_flags->'vendor_workbench'='true'::jsonb AND$n$),
    (14, 'app.b101_vendor_only(uuid,uuid,uuid)', $o$OR l.persona IS DISTINCT FROM 'vendor') AND NOT app.ven33_cancelled(l.id))$o$, $n$OR l.persona IS DISTINCT FROM 'vendor'))$n$),
    (15, 'app.b101_match(uuid,boolean)', $o$ IF first_binding THEN PERFORM app.ven33_connected(c.org_id,c.id,lid,i.id,actor,created,relinked); END IF;
 INSERT INTO app.b101_vendor_confirmations($o$, $n$ INSERT INTO app.b101_vendor_confirmations($n$),
    (16, 'app.b101_match(uuid,boolean)', $o$clock_timestamp(),clock_timestamp(),false,app.line_friend_proven(i.id)) RETURNING id INTO lid$o$, $n$clock_timestamp(),clock_timestamp(),false,false) RETURNING id INTO lid$n$),
    (17, 'app.b101_match(uuid,boolean)', $o$ IF v.flow_id IS NOT NULL AND (v.ven33_purpose IS NOT DISTINCT FROM 'settings' OR app.ven33_link_too_old(c.org_id,c.id,j.created_at))
  AND NOT EXISTS(SELECT 1 FROM public.line_account_links WHERE org_id=c.org_id AND contact_id=c.id AND login_identity_id=i.id
   AND persona='vendor' AND status='linked' AND unlinked_at IS NULL)
 THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;
 -- B-041 S-a2.3: an adopted identity needs its exact active owner before any mutation$o$, $n$ -- B-041 S-a2.3: an adopted identity needs its exact active owner before any mutation$n$),
    (18, 'app.b101_match(uuid,boolean)', $o$contact_id=c.id AND login_identity_id=i.id AND NOT app.ven33_cancelled(id))
   AND (a.user_id IS NULL$o$, $n$contact_id=c.id AND login_identity_id=i.id)
   AND (a.user_id IS NULL$n$),
    (19, 'app.b101_match(uuid,boolean)', $o$WHERE user_id=actor AND id IS DISTINCT FROM i.id AND NOT app.ven33_identity_left(id))$o$, $n$WHERE user_id=actor AND id IS DISTINCT FROM i.id)$n$),
    (20, 'app.b101_match(uuid,boolean)', $o$WHERE login_identity_id=i.id AND (org_id<>c.org_id OR contact_id<>c.id) AND NOT app.ven33_cancelled(id))$o$, $n$WHERE login_identity_id=i.id AND (org_id<>c.org_id OR contact_id<>c.id))$n$)
  ) AS x(n, sig, old, new) ORDER BY n LOOP
    body := pg_get_functiondef(p.sig::regprocedure);
    IF length(body) - length(replace(body, p.old, '')) <> length(p.old) THEN RAISE EXCEPTION 'VEN-33 undo: % changed (%)', p.sig, p.n; END IF;
    EXECUTE replace(body, p.old, p.new);
  END LOOP;
END $undo$;
COMMIT;
