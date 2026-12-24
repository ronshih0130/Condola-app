-- VEN-33: a vendor connects LINE from the job they have just accepted, agrees once, and gets the next job there. The company's bell says
-- who connected, and an administrator can cancel the connection in one step. Builds on vendor_account + vendor_line_match (B-101); there
-- is no switch of its own, and while those are off no vendor can connect. Nothing goes out to a vendor, by LINE or by Email, while
-- the company's vendor_link is not in effect: the link in the message wouldn't open.
-- app.ven33_connections keeps every connection a vendor made and who cancelled it. A cancelled one never comes back through a job link
-- made before the cancellation, and what is left of it doesn't stand in the way of the vendor who connects next.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Why the vendor went to LINE from a job. NULL: the list of all open jobs (VEN-31), as before. connect: nothing is written before the
-- vendor agrees on the page after it. settings: signs in to an existing connection and never makes one.
ALTER TABLE app.b035_vendor_flows ADD COLUMN ven33_purpose text CHECK (ven33_purpose IN ('connect','settings'));

CREATE TABLE app.ven33_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL, contact_id uuid NOT NULL,
  link_id uuid NOT NULL UNIQUE REFERENCES public.line_account_links(id),
  identity_id uuid NOT NULL REFERENCES app.b033_line_identities(id),
  user_id uuid NOT NULL,
  -- The vendor account was made by this connection. false: the vendor had one before, and it stays.
  account_made boolean NOT NULL,
  -- The same person connected again after leaving. Nobody new, so the bell stays quiet.
  again boolean NOT NULL,
  connected_at timestamptz NOT NULL,
  created_tx_id bigint NOT NULL DEFAULT txid_current(),
  cancelled_at timestamptz, cancelled_by uuid,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, contact_id) REFERENCES public.contacts(org_id, id),
  CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL))
);
CREATE INDEX ven33_connections_contact ON app.ven33_connections(org_id, contact_id);
CREATE INDEX ven33_connections_identity ON app.ven33_connections(identity_id);
ALTER TABLE app.ven33_connections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.ven33_connections FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app.ven33_cancelled(p_link uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.ven33_connections x WHERE x.link_id = p_link AND x.cancelled_at IS NOT NULL)
$$;
-- This LINE account has nothing left but cancelled connections.
CREATE FUNCTION app.ven33_identity_left(p_identity uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.ven33_connections x WHERE x.identity_id = p_identity AND x.cancelled_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM public.line_account_links l WHERE l.login_identity_id = p_identity AND NOT app.ven33_cancelled(l.id))
$$;
-- A job link made before the vendor's last cancellation may be in the wrong hands.
CREATE FUNCTION app.ven33_link_too_old(p_org uuid, p_contact uuid, p_made timestamptz) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.ven33_connections x WHERE x.org_id = p_org AND x.contact_id = p_contact AND x.cancelled_at >= p_made)
$$;
-- This company sends vendors LINE messages.
CREATE FUNCTION app.ven33_messages_on(p_org uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(app.b026_accounts_enabled(p_org) AND app.b033_portal_enabled(p_org, 'vendor') AND app.b033_push_enabled(p_org)
    AND app.b120_flag(p_org, 'handoff_notifications_v3') AND app.b120_flag(p_org, 'line_dispatch_push'), false)
$$;

-- A vendor's link opens for this company (the same rule as vendorLinkOn in src/server/vendor-link-rules.ts).
CREATE FUNCTION app.ven33_links_open(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT o.feature_flags->>'vendor_link' = 'true' AND f.value->'enabled' = 'true'::jsonb
      AND jsonb_typeof(f.value->'allowed_org_ids') = 'array' AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)
    FROM public.organizations o JOIN public.platform_settings f ON f.key = 'vendor_link' WHERE o.id = p_org), false)
$$;
-- An administrator cancelled this person's connection to this vendor.
CREATE FUNCTION app.ven33_person_cancelled(p_org uuid, p_contact uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.ven33_connections x WHERE x.org_id = p_org AND x.contact_id = p_contact AND x.user_id = p_user AND x.cancelled_at IS NOT NULL)
$$;

-- Staff who may open this repair: whoever works on repairs, maintenance staff only their own.
CREATE FUNCTION app.ven33_staff_opens(p_org uuid, p_ticket uuid, p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.b120_staff(p_org, 'tickets.update', NULL) s JOIN public.org_members m ON m.id = s.member_id
    JOIN public.maintenance_tickets t ON t.org_id = p_org AND t.id = p_ticket
    WHERE s.user_id = p_actor AND (m.role::text <> 'maintenance' OR NOT app.b059_flag_on(p_org) OR t.assigned_member_id = m.id
      OR EXISTS (SELECT 1 FROM app.b059_unit_assignments a WHERE a.org_id = p_org AND a.unit_id = t.unit_id AND (a.member_id = m.id OR a.invitation_id IN
        (SELECT i.id FROM public.invitations i WHERE i.org_id = p_org AND i.accepted_by = m.user_id AND i.status = 'accepted')))))
$$;
-- Staff who may open this vendor's page. Maintenance staff only for a vendor on a repair they may open.
CREATE FUNCTION app.ven33_staff_sees(p_org uuid, p_contact uuid, p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.b120_staff(p_org, 'tickets.update', NULL) s JOIN public.org_members m ON m.id = s.member_id
    WHERE s.user_id = p_actor
      AND EXISTS (SELECT 1 FROM public.contacts c WHERE c.org_id = p_org AND c.id = p_contact AND c.is_vendor AND c.archived_at IS NULL)
      AND (m.role::text <> 'maintenance' OR EXISTS (SELECT 1 FROM public.repair_vendor_jobs j
        WHERE j.org_id = p_org AND j.vendor_contact_id = p_contact AND app.ven33_staff_opens(p_org, j.ticket_id, p_actor))))
$$;
CREATE FUNCTION app.ven33_notice_current(p_org uuid, p_connection uuid, p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.ven33_connections x WHERE x.org_id = p_org AND x.id = p_connection AND NOT x.again
    AND app.ven33_staff_sees(p_org, x.contact_id, p_actor))
$$;

-- The bell learns one more source, the same way MGT-202 added its own.
ALTER TABLE app.b028_center_events ADD COLUMN ven33_notice_id uuid,
  ADD CONSTRAINT ven33_center_source_fk FOREIGN KEY (org_id, ven33_notice_id) REFERENCES app.ven33_connections(org_id, id),
  ADD CONSTRAINT ven33_center_source_unique UNIQUE (org_id, ven33_notice_id);
DO $checks$
DECLARE kinds text; source text; others text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO STRICT kinds FROM pg_constraint
    WHERE conrelid='app.b028_center_events'::regclass AND conname='b028_center_events_kind_check';
  SELECT pg_get_constraintdef(oid) INTO STRICT source FROM pg_constraint
    WHERE conrelid='app.b028_center_events'::regclass AND conname='b017_center_exact_source';
  IF kinds !~ '^CHECK \(.*\)$' OR source !~ '^CHECK \(.*\)$' THEN RAISE EXCEPTION 'VEN-33 preflight: a check of b028_center_events changed'; END IF;
  -- Every other source column, also one that a later or parallel migration added.
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO STRICT others FROM pg_attribute
    WHERE attrelid='app.b028_center_events'::regclass AND attnum>0 AND NOT attisdropped AND attname<>'ven33_notice_id'
      AND (attname LIKE '%\_event\_id' OR attname LIKE '%\_source\_id' OR attname LIKE '%\_selection\_id' OR attname LIKE '%\_correction\_id'
        OR attname LIKE '%\_notice\_id' OR attname LIKE '%\_change\_id' OR attname IN ('ticket_id','job_id'));
  ALTER TABLE app.b028_center_events DROP CONSTRAINT b028_center_events_kind_check, DROP CONSTRAINT b017_center_exact_source;
  EXECUTE format('ALTER TABLE app.b028_center_events ADD CONSTRAINT b028_center_events_kind_check CHECK (kind=''vendor_line_connected'' OR %s)',
    substr(kinds, 7));
  EXECUTE format('ALTER TABLE app.b028_center_events ADD CONSTRAINT b017_center_exact_source CHECK (
    CASE WHEN ven33_notice_id IS NOT NULL OR kind=''vendor_line_connected''
      THEN ven33_notice_id IS NOT NULL AND kind=''vendor_line_connected'' AND num_nonnulls(%s)=0 ELSE %s END)', others, substr(source, 7));
END $checks$;

-- Kept with the match itself, so that no connection exists without its record and its bell.
CREATE FUNCTION app.ven33_connected(p_org uuid, p_contact uuid, p_link uuid, p_identity uuid, p_user uuid, p_made boolean, p_again boolean) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE x app.ven33_connections; event uuid; told record;
BEGIN
  INSERT INTO app.ven33_connections(org_id, contact_id, link_id, identity_id, user_id, account_made, again, connected_at)
    VALUES (p_org, p_contact, p_link, p_identity, p_user, p_made, p_again, clock_timestamp()) RETURNING * INTO STRICT x;
  IF p_again OR NOT app.j32_flag_on(p_org, 'notification_center_v2') THEN RETURN; END IF;
  FOR told IN SELECT DISTINCT s.member_id, s.user_id FROM app.b120_staff(p_org, 'tickets.update', NULL) s
      WHERE app.ven33_notice_current(p_org, x.id, s.user_id) ORDER BY s.member_id LOOP
    IF event IS NULL THEN
      INSERT INTO app.b028_center_events(org_id, kind, ven33_notice_id, occurred_at) VALUES (p_org, 'vendor_line_connected', x.id, x.connected_at) RETURNING id INTO event;
    END IF;
    INSERT INTO app.b028_center_recipients(org_id, event_id, persona, principal_user_id, member_id) VALUES (p_org, event, 'staff', told.user_id, told.member_id);
  END LOOP;
END $$;

-- What the match and the bell gain. One exact place each, or nothing is applied.
DO $patch$
DECLARE p record; body text;
BEGIN
  FOR p IN SELECT * FROM (VALUES
    -- A cancelled connection is over: it doesn't block this LINE account for another vendor, nor this vendor for another LINE account.
    (1, 'app.b101_match(uuid,boolean)', 'WHERE login_identity_id=i.id AND (org_id<>c.org_id OR contact_id<>c.id))',
      'WHERE login_identity_id=i.id AND (org_id<>c.org_id OR contact_id<>c.id) AND NOT app.ven33_cancelled(id))'),
    (2, 'app.b101_match(uuid,boolean)', 'WHERE user_id=actor AND id IS DISTINCT FROM i.id)',
      'WHERE user_id=actor AND id IS DISTINCT FROM i.id AND NOT app.ven33_identity_left(id))'),
    (3, 'app.b101_match(uuid,boolean)', E'contact_id=c.id AND login_identity_id=i.id)\n   AND (a.user_id IS NULL',
      E'contact_id=c.id AND login_identity_id=i.id AND NOT app.ven33_cancelled(id))\n   AND (a.user_id IS NULL'),
    -- A new connection never comes from a job link made before the last cancellation, nor from signing in to the settings.
    (4, 'app.b101_match(uuid,boolean)', E' -- B-041 S-a2.3: an adopted identity needs its exact active owner before any mutation',
      $n$ IF v.flow_id IS NOT NULL AND (v.ven33_purpose IS NOT DISTINCT FROM 'settings' OR app.ven33_link_too_old(c.org_id,c.id,j.created_at))
  AND NOT EXISTS(SELECT 1 FROM public.line_account_links WHERE org_id=c.org_id AND contact_id=c.id AND login_identity_id=i.id
   AND persona='vendor' AND status='linked' AND unlinked_at IS NULL)
 THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;
 -- B-041 S-a2.3: an adopted identity needs its exact active owner before any mutation$n$),
    -- A new link starts as a friend only on LINE's own word, as in app.b033_link.
    (5, 'app.b101_match(uuid,boolean)', 'clock_timestamp(),clock_timestamp(),false,false) RETURNING id INTO lid',
      'clock_timestamp(),clock_timestamp(),false,app.line_friend_proven(i.id)) RETURNING id INTO lid'),
    (6, 'app.b101_match(uuid,boolean)', E' INSERT INTO app.b101_vendor_confirmations(',
      E' IF first_binding THEN PERFORM app.ven33_connected(c.org_id,c.id,lid,i.id,actor,created,relinked); END IF;\n INSERT INTO app.b101_vendor_confirmations('),
    (7, 'app.b101_vendor_only(uuid,uuid,uuid)', $n$OR l.persona IS DISTINCT FROM 'vendor'))$n$,
      $n$OR l.persona IS DISTINCT FROM 'vendor') AND NOT app.ven33_cancelled(l.id))$n$),
    -- The vendor's own page 「通知」 doesn't need the workbench.
    (8, 'app.b064_vendor_account_flags_on(uuid)', $n$o.feature_flags->'vendor_workbench'='true'::jsonb AND$n$,
      $n$(o.feature_flags->'vendor_workbench'='true'::jsonb OR app.ven33_messages_on(o.id)) AND$n$),
    (9, 'app.b063_vendor_workbench(text,uuid)', $n$o.feature_flags->'vendor_workbench'='true'::jsonb$n$,
      $n$(o.feature_flags->'vendor_workbench'='true'::jsonb OR app.ven33_messages_on(o.id))$n$),
    (11, 'app.b028_center_source_valid()', E' IF NEW.m176_selection_id IS NOT NULL THEN\n',
      $n$ IF NEW.ven33_notice_id IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM app.ven33_connections x WHERE x.org_id=NEW.org_id AND x.id=NEW.ven33_notice_id
      AND x.connected_at=NEW.occurred_at AND x.created_tx_id=txid_current()) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514'; END IF;
  RETURN NULL;
 END IF;
 IF NEW.m176_selection_id IS NOT NULL THEN
$n$),
    (12, 'app.b028_center_recipient_valid()', E' IF e.m176_selection_id IS NOT NULL THEN\n',
      $n$ IF e.ven33_notice_id IS NOT NULL THEN
  IF NEW.persona<>'staff' OR NEW.b120_recipient_id IS NOT NULL
    OR NOT app.ven33_notice_current(NEW.org_id,e.ven33_notice_id,NEW.principal_user_id)
    OR NOT EXISTS(SELECT 1 FROM public.org_members m JOIN public.organizations o ON o.id=NEW.org_id
      WHERE m.id=NEW.member_id AND m.user_id=NEW.principal_user_id AND m.org_id=coalesce(o.live_org_id,o.id) AND m.status='active')
    OR NOT EXISTS(SELECT 1 FROM app.ven33_connections x WHERE x.org_id=e.org_id AND x.id=e.ven33_notice_id AND x.created_tx_id=txid_current()) THEN
    RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF e.m176_selection_id IS NOT NULL THEN
$n$),
    (13, 'app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', 'e.b120_event_id,e.m176_selection_id,', 'e.b120_event_id,e.ven33_notice_id,e.m176_selection_id,'),
    (14, 'app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', E'  ELSIF r.b120_event_id IS NOT NULL THEN\n',
      $n$  ELSIF r.ven33_notice_id IS NOT NULL THEN
   IF p_persona<>'staff' OR NOT app.ven33_notice_current(p_org,r.ven33_notice_id,v_actor)
     OR NOT EXISTS(SELECT 1 FROM public.org_members m WHERE m.id=r.member_id AND m.user_id=v_actor AND m.role::text=p_role) THEN CONTINUE; END IF;
  ELSIF r.b120_event_id IS NOT NULL THEN
$n$),
    (15, 'app.b028_center_mark_commit()', E' ELSIF NEW.persona=\'owner\' AND NOT EXISTS (SELECT 1 FROM public.organizations o ',
      $n$ ELSIF EXISTS(SELECT 1 FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
     WHERE r.org_id=NEW.org_id AND r.id=NEW.recipient_id AND e.ven33_notice_id IS NOT NULL
       AND (NEW.persona<>'staff' OR r.principal_user_id IS DISTINCT FROM NEW.actor_id
         OR NOT app.ven33_notice_current(NEW.org_id,e.ven33_notice_id,NEW.actor_id))) THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501';
 ELSIF NEW.persona='owner' AND NOT EXISTS (SELECT 1 FROM public.organizations o $n$),
    (16, 'app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', 'e.b120_event_id,e.m176_selection_id', 'e.b120_event_id,e.ven33_notice_id,e.m176_selection_id'),
    (17, 'app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', E'   ELSIF ev.b120_event_id IS NOT NULL THEN\n',
      $n$   ELSIF ev.ven33_notice_id IS NOT NULL THEN
    -- The vendor's page. It belongs to no property.
    org_timezone:=v_tz;
    IF p_mark IS NOT NULL THEN dest_kind:='vendor'; SELECT x.contact_id INTO dest_ref FROM app.ven33_connections x WHERE x.org_id=p_org AND x.id=ev.ven33_notice_id; END IF;
    RETURN NEXT; CONTINUE;
   ELSIF ev.b120_event_id IS NOT NULL THEN
$n$),
    -- The one check before anything goes out to a vendor, asked by every sender at the moment of sending: a new job, a confirmed time,
    -- a reopened repair, a recorded acceptance, by LINE and by Email. A bell isn't sent, so it doesn't ask.
    (18, 'app.b120_recipient_current(uuid,uuid,boolean,boolean)', E' IF e.actor_id IS NOT NULL AND r.principal_id=e.actor_id THEN RETURN false; END IF;\n',
      E' IF p_outbound AND r.persona=\'vendor\' AND NOT app.ven33_links_open(p_org) THEN RETURN false; END IF;\n IF e.actor_id IS NOT NULL AND r.principal_id=e.actor_id THEN RETURN false; END IF;\n'),
    -- The matter doesn't go away with a cancelled connection: the vendor still has to know, so staff read the line.
    (19, 'app.line_now_gone(uuid)', ' ELSE c.user_id END) THEN RETURN true; END IF;',
      ' ELSE c.user_id END) AND NOT (h.persona=''vendor'' AND app.ven33_person_cancelled(h.org_id,h.contact_id,h.principal_id)) THEN RETURN true; END IF;'),
    -- PLT-55-AC16a: the vendor didn't get the message that the time is confirmed.
    (20, 'app.line_now_staff_note(uuid,text,uuid[])', $n$WHEN 'question' THEN ARRAY['visit_proposed']$n$,
      $n$WHEN 'question' THEN ARRAY['visit_proposed'] WHEN 'confirmed' THEN ARRAY['vendor_time_confirmed']$n$),
    (21, 'app.line_now_staff_note(uuid,text,uuid[])', $n$WHEN p_source IN ('visit','question') THEN$n$, $n$WHEN p_source IN ('visit','question','confirmed') THEN$n$)
  ) AS x(n, sig, anchor, now_reads) ORDER BY n LOOP
    body := pg_get_functiondef(p.sig::regprocedure);
    IF (length(body) - length(replace(body, p.anchor, ''))) <> length(p.anchor) THEN
      RAISE EXCEPTION 'VEN-33 preflight: % changed (%)', p.sig, p.n; END IF;
    EXECUTE replace(body, p.anchor, p.now_reads);
  END LOOP;
END $patch$;

-- What a bell row says. Only the signed-in person's own rows.
CREATE FUNCTION app.ven33_notice_content(p_org uuid, p_recipients uuid[]) RETURNS TABLE(recipient_id uuid, vendor text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT r.id, c.display_name FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
  JOIN app.ven33_connections x ON x.org_id=e.org_id AND x.id=e.ven33_notice_id JOIN public.contacts c ON c.org_id=x.org_id AND c.id=x.contact_id
  WHERE r.org_id=p_org AND r.id=ANY(p_recipients) AND r.persona='staff' AND r.principal_user_id=auth.uid()
    AND app.ven33_notice_current(p_org, x.id, r.principal_user_id)
$$;

-- The vendor's own consent, in the transaction of the match it belongs to (same wording and version as app.b120_self_channels).
CREATE FUNCTION app.ven33_agree(p_flow uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_link uuid;
BEGIN
  SELECT r.link_id INTO v_link FROM app.b101_vendor_confirmations r JOIN app.b033_line_flows f ON f.id = r.flow_id
    JOIN app.b035_vendor_flows v ON v.flow_id = f.id AND v.ven33_purpose = 'connect'
    WHERE r.flow_id = p_flow AND r.closed_at IS NULL AND f.expires_at > clock_timestamp() FOR UPDATE OF r;
  UPDATE public.line_account_links SET notification_opt_in = true, consented_at = clock_timestamp(), consent_text_key = 'line.notification.vendor.v1'
    WHERE id = v_link AND persona = 'vendor' AND status = 'linked' AND unlinked_at IS NULL;
  RETURN FOUND;
END $$;

-- What the job page may say about LINE to whoever holds this link. p_session: the signed-in person, if any. p_just: they come straight
-- back from connecting, in a browser that keeps somebody else's sign-in.
CREATE FUNCTION app.ven33_job_line(p_token_hash text, p_session_hash text, p_just boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE j record; k record; v_mine boolean;
BEGIN
  SELECT x.org_id, x.vendor_contact_id AS contact, x.created_at INTO j FROM public.repair_vendor_jobs x
    JOIN public.maintenance_tickets t ON t.org_id = x.org_id AND t.id = x.ticket_id AND t.assigned_vendor_contact_id = x.vendor_contact_id
    JOIN public.contacts c ON c.org_id = x.org_id AND c.id = x.vendor_contact_id AND c.is_vendor AND c.archived_at IS NULL
    WHERE x.token_hash = p_token_hash AND x.active AND x.revoked_at IS NULL AND x.expires_at > clock_timestamp()
      AND x.scope = 'case_collaboration' AND x.sharing_approved_at IS NOT NULL AND t.status::text NOT IN ('closed','cancelled');
  IF NOT FOUND OR NOT app.ven33_messages_on(j.org_id) THEN RETURN jsonb_build_object('state','none'); END IF;
  SELECT l.is_friend AND i.friend_state AS friend, -- LINE's own word, for this company or for everybody, and no page has said something newer elsewhere.
      l.friend_event_at IS NOT NULL OR greatest(i.friend_answered_at, i.friend_state_at) >= coalesce(i.friend_opened_at, '-infinity') AS known,
      l.notification_opt_in AND app.b120_category_allowed(j.org_id,'vendor',j.contact,'handoff_action') AS receives, l.linked_at, i.user_id, ch.oa_basic_id
    INTO k FROM public.line_account_links l JOIN app.b033_line_identities i ON i.id = l.login_identity_id AND i.status = 'linked' AND i.unlinked_at IS NULL
    JOIN public.line_channels ch ON ch.id = l.line_channel_id
    WHERE l.org_id = j.org_id AND l.contact_id = j.contact AND l.persona = 'vendor' AND l.status = 'linked' AND l.unlinked_at IS NULL
      AND l.line_channel_id = app.b033_selected_channel(j.org_id) AND app.b033_contact_user(l.org_id, l.contact_id, 'vendor') = i.user_id
    ORDER BY l.linked_at DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('state', CASE WHEN app.ven33_link_too_old(j.org_id, j.contact, j.created_at) THEN 'none' ELSE 'offer' END);
  END IF;
  v_mine := EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.token_hash = p_session_hash AND s.user_id = k.user_id
    AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp());
  IF NOT v_mine AND app.ven33_link_too_old(j.org_id, j.contact, j.created_at) THEN RETURN jsonb_build_object('state','none'); END IF;
  IF NOT v_mine AND NOT (p_just IS TRUE AND k.linked_at > clock_timestamp() - interval '15 minutes') THEN RETURN jsonb_build_object('state','taken'); END IF;
  RETURN jsonb_build_object('state','connected','signedIn',v_mine,'receives',k.receives,
    'friend', CASE WHEN k.friend THEN 'yes' WHEN k.known THEN 'no' ELSE 'unknown' END, 'friendId', k.oa_basic_id);
END $$;

-- What became of the LINE message about a job, for the company. NULL: as before, nothing to say. LINE's yes means that it took the
-- message, not that anybody got or read it. The rules for "not sent" and "unknown" are those of app.line_now_staff_note.
CREATE FUNCTION app.ven33_job_message(p_org uuid, p_job uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE d record; v_at timestamptz; v record;
BEGIN
  SELECT y.contact_id AS vendor, x.* INTO d FROM app.b120_handoff_events e JOIN app.b120_handoff_recipients y ON y.org_id = e.org_id AND y.event_id = e.id AND y.persona = 'vendor'
    JOIN app.b120_handoff_deliveries x ON x.org_id = y.org_id AND x.recipient_id = y.id
    WHERE e.org_id = p_org AND e.kind = 'dispatch_assigned' AND e.source_table = 'repair_vendor_jobs' AND e.source_id = p_job;
  IF NOT FOUND OR d.before_release THEN RETURN NULL; END IF;
  IF d.status = 'sent' THEN
    SELECT r.completed_at INTO v_at FROM app.b033_push_reservations r WHERE r.claim_id = d.claim_id;
    -- The first message since this vendor connected: staff are asked to check that it was really the vendor.
    RETURN CASE WHEN EXISTS (SELECT 1 FROM app.ven33_connections x JOIN public.line_account_links l ON l.id = x.link_id
        AND l.status = 'linked' AND l.unlinked_at IS NULL WHERE x.org_id = p_org AND x.contact_id = d.vendor AND NOT x.again
          AND x.connected_at < v_at AND NOT EXISTS (
            SELECT 1 FROM app.b120_handoff_recipients h2 JOIN app.b120_handoff_deliveries d2 ON d2.org_id = h2.org_id AND d2.recipient_id = h2.id
            JOIN app.b033_push_reservations r2 ON r2.claim_id = d2.claim_id AND r2.status = 'settled'
            WHERE h2.org_id = p_org AND h2.contact_id = d.vendor AND h2.persona = 'vendor' AND d2.status = 'sent'
              AND r2.completed_at > x.connected_at AND r2.completed_at < v_at)) THEN 'sentFirst' ELSE 'sent' END;
  END IF;
  IF d.status = 'withheld' AND d.reason IN ('line_unknown','line_refused','line_not_sent') THEN
    RETURN CASE WHEN app.line_now_gone(d.claim_id) THEN NULL WHEN d.reason = 'line_unknown' THEN 'unknown' ELSE 'refused' END;
  END IF;
  IF d.status <> 'pending' OR NOT d.checked THEN RETURN NULL; END IF;
  SELECT * INTO v FROM app.line_now_end(d.claim_id);
  IF v.status <> 'withheld' OR NOT (v.asked OR d.held_reason IS NOT NULL OR d.close_at <= clock_timestamp()) THEN RETURN NULL; END IF;
  RETURN CASE WHEN v.asked THEN 'unknown' ELSE 'refused' END;
END $$;

-- The vendor's page. link NULL: not connected. cancelled_at: an earlier connection was cancelled. No row: this person may not see it.
CREATE FUNCTION app.ven33_vendor_page(p_org uuid, p_contact uuid, p_actor uuid)
RETURNS TABLE(name text, phone text, messages_on boolean, link uuid, connected_at timestamptz, cancelled_at timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.display_name, c.phone_e164, app.ven33_messages_on(p_org), l.id, l.linked_at,
    (SELECT max(x.cancelled_at) FROM app.ven33_connections x WHERE x.org_id = p_org AND x.contact_id = p_contact)
  FROM public.contacts c LEFT JOIN LATERAL (SELECT k.id, k.linked_at FROM public.line_account_links k WHERE k.org_id = p_org AND k.contact_id = p_contact
    AND k.persona = 'vendor' AND k.status = 'linked' AND k.unlinked_at IS NULL ORDER BY k.linked_at DESC LIMIT 1) l ON true
  WHERE c.org_id = p_org AND c.id = p_contact AND app.ven33_staff_sees(p_org, p_contact, p_actor)
$$;
-- The vendor's open repairs, also one given to somebody else since while the vendor's link still works. Only those this person may open.
CREATE FUNCTION app.ven33_vendor_repairs(p_org uuid, p_contact uuid, p_actor uuid) RETURNS TABLE(id uuid, number text, title text, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT t.id, t.ticket_number::text, t.title, t.status::text FROM public.maintenance_tickets t
  WHERE t.org_id = p_org AND t.status::text NOT IN ('closed','cancelled') AND app.ven33_staff_sees(p_org, p_contact, p_actor)
    AND (t.assigned_vendor_contact_id = p_contact OR EXISTS (SELECT 1 FROM public.repair_vendor_jobs j WHERE j.org_id = p_org AND j.ticket_id = t.id
      AND j.vendor_contact_id = p_contact AND j.active AND j.revoked_at IS NULL AND j.expires_at > clock_timestamp()))
    AND app.ven33_staff_opens(p_org, t.id, p_actor)
  ORDER BY t.created_at DESC, t.id
$$;

-- An administrator cancels one connection: the LINE link, the vendor account it made, that account's sessions, its access to this
-- vendor's jobs and every message still waiting end together. An account the vendor had before stays. Order of the locks as in
-- app.b101_match. false: it was already cancelled.
ALTER TABLE app.b026_vendor_link_events DROP CONSTRAINT b026_vendor_link_events_reason_check;
ALTER TABLE app.b026_vendor_link_events ADD CONSTRAINT b026_vendor_link_events_reason_check
 CHECK(reason IN ('invited_claim','login_open_job','staff_correct','staff_unlink','staff_rebind','line_first_binding','vendor_not_mine','line_confirmed','line_relink','line_cancelled'));

CREATE FUNCTION app.ven33_cancel(p_org uuid, p_live uuid, p_env text, p_session uuid, p_contact uuid, p_link uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE v_actor uuid; k record; a app.b026_vendor_accounts; v_made boolean; v_own boolean; v_notices uuid[]; v_attempts uuid[]; r record; v_end record;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'Retry transaction' USING ERRCODE = '40001'; END IF;
  -- The order of src/server/person-lock.ts: the LINE account and the contact, the person, then the company and the sessions. So who asks
  -- is checked in the middle. Nothing is written before that.
  PERFORM pg_advisory_xact_lock(hashtextextended('b026/accounts/' || p_org::text, 0));
  SELECT l.id, l.contact_id, l.linked_at, i.id AS identity, i.user_id, i.provider_user_hash AS hash, i.line_channel_id AS channel INTO k
    FROM public.line_account_links l JOIN app.b033_line_identities i ON i.id = l.login_identity_id
    WHERE l.org_id = p_org AND l.id = p_link AND l.contact_id = p_contact AND l.persona = 'vendor';
  IF FOUND THEN
    PERFORM app.lock_line_owner('line', k.hash);
    PERFORM 1 FROM app.b033_line_identities WHERE id = k.identity FOR UPDATE;
    PERFORM 1 FROM public.line_account_links WHERE id = k.id FOR UPDATE;
    PERFORM 1 FROM public.contacts WHERE org_id = p_org AND id = p_contact FOR UPDATE;
    SELECT * INTO a FROM app.b026_vendor_accounts WHERE org_id = p_org AND contact_id = p_contact AND user_id = k.user_id FOR UPDATE;
    PERFORM 1 FROM auth.users WHERE id = k.user_id FOR NO KEY UPDATE;
  END IF;
  v_actor := app.b135b_admit_admin(p_org, p_live, p_env, p_session);
  IF k.id IS NULL THEN RAISE EXCEPTION 'notFound' USING ERRCODE = 'P0078'; END IF;
  IF app.ven33_cancelled(k.id) THEN RETURN false; END IF;
  -- The person left by themselves, or somebody else is connected by now.
  IF NOT EXISTS (SELECT 1 FROM public.line_account_links WHERE id = k.id AND status = 'linked' AND unlinked_at IS NULL) THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0078'; END IF;

  -- Messages the vendor still waits for don't go out any more. While the connection is still there, app.line_now_end says what each one
  -- was: one the vendor should have got ends with the line that staff read, never without a word. One that LINE is being asked about
  -- right now is left to its sender, which looks at the connection again before every request.
  FOR r IN SELECT d.claim_id FROM app.b120_handoff_recipients h JOIN app.b120_handoff_deliveries d ON d.org_id = h.org_id AND d.recipient_id = h.id
      WHERE h.org_id = p_org AND h.contact_id = p_contact AND h.persona = 'vendor' AND d.status = 'pending' AND app.line_now_claim(d.claim_id)
      ORDER BY d.claim_id LOOP
    CONTINUE WHEN NOT pg_try_advisory_xact_lock(hashtextextended(r.claim_id::text, 33));
    PERFORM 1 FROM app.b120_handoff_deliveries d WHERE d.claim_id = r.claim_id AND d.status = 'pending' FOR UPDATE SKIP LOCKED;
    CONTINUE WHEN NOT FOUND OR EXISTS (SELECT 1 FROM app.b033_push_reservations x WHERE x.claim_id = r.claim_id AND x.status = 'dispatching'
      AND x.started_at > clock_timestamp() - interval '15 seconds');
    SELECT * INTO v_end FROM app.line_now_end(r.claim_id);
    PERFORM app.line_now_write(r.claim_id, v_end.status, v_end.reason);
  END LOOP;

  v_made := a.user_id IS NOT NULL AND a.invite_id IS NULL;
  INSERT INTO app.ven33_connections(org_id, contact_id, link_id, identity_id, user_id, account_made, again, connected_at)
    VALUES (p_org, p_contact, k.id, k.identity, k.user_id, v_made, false, coalesce(k.linked_at, clock_timestamp())) ON CONFLICT (link_id) DO NOTHING;
  UPDATE app.ven33_connections SET cancelled_at = clock_timestamp(), cancelled_by = v_actor WHERE link_id = k.id;
  -- The recipient kept for sending goes with it (b137_link_purge).
  UPDATE public.line_account_links SET status = 'unlinked', unlinked_at = now(), notification_opt_in = false WHERE id = k.id;
  INSERT INTO public.audit_log(org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, new_row)
    VALUES (p_org, v_actor, 'app', 'contacts', p_contact, 'update', 'vendor_line_cancelled', jsonb_build_object('identityId', k.identity, 'linkId', k.id));

  -- What this person claimed or put aside is open again for the vendor who connects next.
  FOR r IN DELETE FROM app.b026_vendor_job_accounts x WHERE x.org_id = p_org AND x.contact_id = p_contact AND (x.user_id = k.user_id OR (x.user_id IS NULL
      AND EXISTS (SELECT 1 FROM app.b026_vendor_link_events v WHERE v.org_id = p_org AND v.job_id = x.job_id AND v.actor_id = k.user_id AND v.reason = 'vendor_not_mine')))
      RETURNING x.job_id, x.user_id LOOP
    INSERT INTO app.b026_vendor_link_events(org_id, job_id, contact_id, previous_user_id, user_id, actor_id, reason)
      VALUES (p_org, r.job_id, p_contact, r.user_id, NULL, v_actor, 'line_cancelled');
  END LOOP;
  INSERT INTO app.b026_vendor_link_events(org_id, contact_id, previous_user_id, user_id, actor_id, reason)
    VALUES (p_org, p_contact, k.user_id, NULL, v_actor, 'line_cancelled');
  IF v_made THEN
    DELETE FROM app.b026_vendor_accounts WHERE org_id = p_org AND contact_id = p_contact AND user_id = k.user_id;
  ELSIF a.user_id IS NOT NULL THEN
    UPDATE app.b026_vendor_accounts SET line_identity_id = NULL WHERE org_id = p_org AND contact_id = p_contact AND line_identity_id = k.identity;
    DELETE FROM app.b101_vendor_confirmations WHERE org_id = p_org AND contact_id = p_contact AND identity_id = k.identity;
  END IF;
  -- Every session that came through this LINE account. An account the connection made has no other way in, so all of them.
  v_own := EXISTS (SELECT 1 FROM auth.users u WHERE u.id = k.user_id AND u.email LIKE 'line-vendor-%@line.invalid');
  WITH gone AS (SELECT s.id FROM public.auth_sessions s WHERE s.user_id = k.user_id AND s.revoked_at IS NULL AND (v_own
      OR EXISTS (SELECT 1 FROM app.b033_line_sessions y WHERE y.session_id = s.id AND y.identity_id = k.identity))),
    contexts AS (UPDATE app.session_contexts SET revoked_at = now(), revision = revision + 1 WHERE session_id IN (SELECT id FROM gone) AND revoked_at IS NULL)
  UPDATE public.auth_sessions SET revoked_at = now() WHERE id IN (SELECT id FROM gone);
  -- Half-finished visits to LINE, this person's and from this vendor's job links.
  UPDATE app.b033_line_flows SET consumed_at = clock_timestamp() WHERE id IN (SELECT f.id FROM app.b033_line_flows f WHERE f.org_id = p_org
    AND f.persona = 'vendor' AND f.consumed_at IS NULL AND (f.verified_hash = k.hash OR f.id IN (SELECT v.flow_id FROM app.b035_vendor_flows v
      JOIN public.repair_vendor_jobs j ON j.id = v.job_id WHERE j.org_id = p_org AND j.vendor_contact_id = p_contact)) FOR UPDATE SKIP LOCKED);
  -- The switches were that person's choice.
  DELETE FROM app.b120_handoff_preferences WHERE org_id = p_org AND contact_id = p_contact AND persona = 'vendor';

  -- What else waits: older notices, and messages that only inform. One that is being sent right now is skipped, never waited for.
  SELECT coalesce(array_agg(n.id), '{}') INTO v_notices FROM (SELECT x.id FROM public.notifications x WHERE x.org_id = p_org AND x.recipient_contact_id = p_contact
    AND x.status = 'queued' AND (x.event_type LIKE 'dispatch\_%' OR EXISTS (SELECT 1 FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients h
      ON h.org_id = d.org_id AND h.id = d.recipient_id WHERE d.org_id = p_org AND d.notification_id = x.id AND h.persona = 'vendor' AND NOT (d.status = 'pending' AND app.line_now_claim(d.claim_id)))) FOR UPDATE SKIP LOCKED) n;
  UPDATE public.notifications SET status = 'cancelled' WHERE org_id = p_org AND id = ANY(v_notices);
  SELECT coalesce(array_agg(t.id), '{}') INTO v_attempts FROM (SELECT x.id FROM app.b028_delivery_attempts x WHERE x.org_id = p_org AND x.status = 'queued'
    AND ((x.source_kind = 'line_notification' AND x.source_id = ANY(v_notices)) OR (x.source_kind = 'b120_handoff' AND EXISTS (SELECT 1
      FROM app.b120_handoff_recipients h WHERE h.org_id = p_org AND h.id = x.source_id AND h.contact_id = p_contact AND h.persona = 'vendor')))
    FOR UPDATE SKIP LOCKED) t;
  UPDATE app.b028_delivery_attempts SET status = 'failed', failure_code = 'vendor_line_cancelled', updated_at = clock_timestamp() WHERE id = ANY(v_attempts);
  UPDATE app.b120_handoff_deliveries SET status = 'suppressed', reason = 'vendor_line_cancelled' WHERE claim_id IN (SELECT d.claim_id
    FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients h ON h.org_id = d.org_id AND h.id = d.recipient_id
    WHERE d.org_id = p_org AND h.contact_id = p_contact AND h.persona = 'vendor'
      AND ((d.status = 'pending' AND NOT app.line_now_claim(d.claim_id)) OR (d.status = 'email' AND d.email_attempt_id = ANY(v_attempts))) FOR UPDATE OF d SKIP LOCKED);
  UPDATE public.deliveries SET status = 'skipped', error = 'vendor_line_cancelled' WHERE org_id = p_org AND status = 'queued' AND notification_id = ANY(v_notices);
  -- A message that was reserved but never tried gives its place in the monthly count back.
  FOR r IN SELECT x.claim_id, x.line_channel_id, x.period_month FROM app.b033_push_reservations x WHERE x.org_id = p_org AND x.notification_id = ANY(v_notices)
      AND x.status = 'reserved' AND x.attempt_count = 0 AND NOT x.has_unknown ORDER BY x.claim_id FOR UPDATE SKIP LOCKED LOOP
    UPDATE app.b033_org_push_budgets SET reserved = reserved - 1 WHERE org_id = p_org AND line_channel_id = r.line_channel_id AND period_month = r.period_month;
    UPDATE public.line_push_usage SET reserved_count = reserved_count - 1, updated_at = now() WHERE line_channel_id = r.line_channel_id AND period_month = r.period_month;
    UPDATE app.b033_push_reservations SET status = 'released', completed_at = now(), owner_token = NULL WHERE claim_id = r.claim_id;
  END LOOP;
  RETURN true;
END $$;

DO $grants$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['ven33_cancelled(uuid)','ven33_identity_left(uuid)','ven33_link_too_old(uuid,uuid,timestamptz)','ven33_messages_on(uuid)',
    'ven33_links_open(uuid)','ven33_person_cancelled(uuid,uuid,uuid)',
    'ven33_staff_opens(uuid,uuid,uuid)','ven33_staff_sees(uuid,uuid,uuid)','ven33_notice_current(uuid,uuid,uuid)','ven33_connected(uuid,uuid,uuid,uuid,uuid,boolean,boolean)',
    'ven33_notice_content(uuid,uuid[])','ven33_agree(uuid)','ven33_job_line(text,text,boolean)','ven33_job_message(uuid,uuid)',
    'ven33_vendor_page(uuid,uuid,uuid)','ven33_vendor_repairs(uuid,uuid,uuid)','ven33_cancel(uuid,uuid,text,uuid,uuid,uuid)'] LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION app.' || f || ' FROM PUBLIC, anon, authenticated, service_role';
  END LOOP;
END $grants$;
GRANT EXECUTE ON FUNCTION app.ven33_notice_content(uuid,uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION app.ven33_link_too_old(uuid,uuid,timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION app.ven33_agree(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION app.ven33_job_line(text,text,boolean) TO service_role;
GRANT EXECUTE ON FUNCTION app.ven33_job_message(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION app.ven33_vendor_page(uuid,uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION app.ven33_vendor_repairs(uuid,uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION app.ven33_cancel(uuid,uuid,text,uuid,uuid,uuid) TO service_role;
COMMIT;
