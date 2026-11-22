-- MGT-136-AC6 (Brand 3.0 Round 9, OQ-119 = A; Ron 2026-11-21 「A.」, story 「核准」; DECISIONS 2026-11-21 round 9).
-- A vendor who unlinked LINE and links the SAME LINE account again to the same contact, whose account they still
-- own, is recorded as its own event: link-event reason 'line_relink' and audit event 'vendor_line_relink'. The
-- first-ever link keeps 'line_first_binding' / 'vendor_line_first_binding'. A different LINE account is unchanged.
-- Changes exactly two objects: the reason CHECK on app.b026_vendor_link_events (adds 'line_relink') and
-- app.b101_match (CREATE OR REPLACE: same signature, owner, SECURITY DEFINER, search_path and grants; body identical
-- to 20261115180000 except the relink detection and the event branch). No table, column, policy, grant or flag
-- change; no data change.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

ALTER TABLE app.b026_vendor_link_events DROP CONSTRAINT b026_vendor_link_events_reason_check;
ALTER TABLE app.b026_vendor_link_events ADD CONSTRAINT b026_vendor_link_events_reason_check
 CHECK(reason IN ('invited_claim','login_open_job','staff_correct','staff_unlink','staff_rebind','line_first_binding','vendor_not_mine','line_confirmed','line_relink'));

CREATE OR REPLACE FUNCTION app.b101_match(p_flow uuid,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE f app.b033_line_flows; v app.b035_vendor_flows; j public.repair_vendor_jobs;
 c public.contacts; i app.b033_line_identities; a app.b026_vendor_accounts;
 actor uuid; lid uuid; first_binding boolean:=false; created boolean:=false; relinked boolean:=false;
BEGIN
 SELECT * INTO f FROM app.b033_line_flows WHERE id=p_flow FOR UPDATE;
 IF NOT FOUND OR f.return_path<>'/v/link' OR f.kind<>'login' OR f.persona<>'vendor'
 OR f.verified_hash IS NULL OR f.oauth_started_at IS NULL OR f.pkce_hash IS NULL
 OR f.expires_at<=clock_timestamp() OR f.consumed_at IS NOT NULL OR f.attempts>5
 THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 PERFORM app.b101_lock(f.org_id,p_env_v2);
 IF app.b033_selected_channel(f.org_id) IS DISTINCT FROM f.line_channel_id
 THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 -- Serialize B101 across channels as well as the B033 identity lock.
 PERFORM pg_advisory_xact_lock(hashtextextended(f.verified_hash,101));
 PERFORM pg_advisory_xact_lock(hashtextextended(f.line_channel_id::text||f.verified_hash,33));
 SELECT * INTO i FROM app.b033_line_identities WHERE line_channel_id=f.line_channel_id AND provider_user_hash=f.verified_hash FOR UPDATE;
 IF EXISTS(SELECT 1 FROM app.b033_line_identities WHERE provider_user_hash=f.verified_hash AND line_channel_id<>f.line_channel_id)
 OR (i.id IS NOT NULL AND (i.status<>'linked' OR i.unlinked_at IS NOT NULL OR i.persona<>'vendor'))
 THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;
 SELECT * INTO v FROM app.b035_vendor_flows WHERE flow_id=f.id;
 IF FOUND THEN
  SELECT * INTO j FROM public.repair_vendor_jobs WHERE id=v.job_id AND org_id=f.org_id;
  PERFORM 1 FROM public.maintenance_tickets WHERE id=j.ticket_id AND org_id=f.org_id FOR UPDATE NOWAIT;
  PERFORM 1 FROM public.repair_vendor_jobs WHERE ticket_id=j.ticket_id AND org_id=f.org_id ORDER BY id FOR UPDATE NOWAIT;
  SELECT x.* INTO j FROM public.repair_vendor_jobs x JOIN public.maintenance_tickets t ON t.id=x.ticket_id AND t.org_id=x.org_id
   WHERE x.id=v.job_id AND x.org_id=f.org_id AND x.token_hash=v.token_hash
   AND x.vendor_contact_id=v.b101_contact_id AND x.vendor_contact_id=t.assigned_vendor_contact_id AND x.active AND x.revoked_at IS NULL
   AND x.expires_at>clock_timestamp() AND x.scope='case_collaboration' AND x.sharing_approved_at IS NOT NULL
   AND t.status::text NOT IN ('closed','cancelled');
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
  SELECT * INTO c FROM public.contacts WHERE id=j.vendor_contact_id AND org_id=f.org_id FOR UPDATE NOWAIT;
 ELSE
  -- Subsequent sign-in needs the exact established binding, never another token.
  SELECT x.* INTO c FROM public.contacts x JOIN public.line_account_links l ON l.contact_id=x.id AND l.org_id=x.org_id
   WHERE l.login_identity_id=i.id AND l.org_id=f.org_id AND l.persona='vendor' AND l.status='linked' AND l.unlinked_at IS NULL;
  IF c.id IS NOT NULL THEN SELECT * INTO c FROM public.contacts WHERE id=c.id AND org_id=c.org_id FOR UPDATE NOWAIT; END IF;
 END IF;
 IF c.id IS NULL OR NOT c.is_vendor OR c.is_owner OR c.is_tenant OR c.archived_at IS NOT NULL
 THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 SELECT * INTO a FROM app.b026_vendor_accounts WHERE org_id=c.org_id AND contact_id=c.id FOR UPDATE;
 actor:=coalesce(i.user_id,a.user_id,c.user_id);
 -- User FK writers (staff/contact membership) cannot race this authority check.
 IF actor IS NOT NULL THEN PERFORM 1 FROM auth.users WHERE id=actor FOR UPDATE NOWAIT; END IF;
 IF (a.user_id IS NOT NULL AND a.user_id IS DISTINCT FROM actor)
 OR (c.user_id IS NOT NULL AND c.user_id IS DISTINCT FROM actor)
 OR (actor IS NOT NULL AND NOT app.b101_vendor_only(actor,c.org_id,c.id))
 -- Only a LINKED link counts; an unlinked (historical) row never blocks the contact's next binding.
 OR EXISTS(SELECT 1 FROM public.line_account_links WHERE org_id=c.org_id AND contact_id=c.id AND status='linked' AND unlinked_at IS NULL
   AND (login_identity_id IS DISTINCT FROM i.id OR persona IS DISTINCT FROM 'vendor'))
 OR EXISTS(SELECT 1 FROM public.line_account_links WHERE login_identity_id=i.id AND (org_id<>c.org_id OR contact_id<>c.id))
 OR EXISTS(SELECT 1 FROM app.b033_line_identities WHERE user_id=actor AND id IS DISTINCT FROM i.id)
 -- A surviving LINKED LINE link for this contact is valid only with the exact current account. After a staff
 -- rebind (account deleted, old link left linked) the removed user must not silently re-create the account.
 OR (EXISTS(SELECT 1 FROM public.line_account_links WHERE org_id=c.org_id AND contact_id=c.id AND status='linked' AND unlinked_at IS NULL)
   AND (a.user_id IS NULL OR a.user_id IS DISTINCT FROM i.user_id))
 -- This identity's own history with this contact (any status): it may come back only to the exact current account,
 -- so a user removed by a staff rebind cannot return by unlinking and relinking once the new invite lapses.
 OR (EXISTS(SELECT 1 FROM public.line_account_links WHERE org_id=c.org_id AND contact_id=c.id AND login_identity_id=i.id)
   AND (a.user_id IS NULL OR a.user_id IS DISTINCT FROM i.user_id))
 -- Management already named the account holder: ANY live (unclaimed, unrevoked, unexpired) invitation blocks LINE
 -- first binding, with no invitee exemption. The invitee claims by email first; a later LINE sign-in then binds to the
 -- claimed account through the rules above. The caller shows only the approved V-LINK error.
 OR (a.user_id IS NULL AND EXISTS(SELECT 1 FROM app.b026_vendor_account_invites WHERE org_id=c.org_id AND contact_id=c.id
   AND claimed_at IS NULL AND revoked_at IS NULL AND expires_at>clock_timestamp()))
 THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;
 IF i.id IS NULL THEN
  IF v.flow_id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
  IF actor IS NULL THEN
   -- Unreachable mailbox; LINE is the credential. No password and no email sent.
   actor:=app.provision_portal_user('line-vendor-'||gen_random_uuid()::text||'@line.invalid',c.display_name,NULL);
  END IF;
  INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona)
   VALUES(f.line_channel_id,f.verified_hash,actor,'vendor') RETURNING * INTO i;
  first_binding:=true;
 END IF;
 IF a.user_id IS NULL THEN
  IF v.flow_id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
  INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,line_identity_id) VALUES(c.org_id,c.id,actor,i.id);
  created:=true;
 ELSE
  -- Existing invite provenance is retained: invitation-created accounts keep their B-026 auto-link (see below).
  UPDATE app.b026_vendor_accounts SET line_identity_id=i.id WHERE org_id=c.org_id AND contact_id=c.id;
 END IF;
 SELECT id INTO lid FROM public.line_account_links WHERE login_identity_id=i.id AND org_id=c.org_id AND contact_id=c.id
  AND persona='vendor' AND status='linked' AND unlinked_at IS NULL;
 IF lid IS NULL THEN
  IF v.flow_id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
  -- MGT-136-AC6: the same LINE identity, already known (not created above), linking again to the same contact whose
  -- account it still owns (not created above), after an earlier link of its own to this contact. Any earlier row
  -- counts: none is linked here (lid IS NULL). A different LINE identity never matches (login_identity_id=i.id).
  relinked:=NOT first_binding AND NOT created AND EXISTS(SELECT 1 FROM public.line_account_links
   WHERE org_id=c.org_id AND contact_id=c.id AND login_identity_id=i.id AND persona='vendor');
  INSERT INTO public.line_account_links(org_id,contact_id,line_channel_id,status,login_identity_id,persona,identity_verified_at,linked_at,notification_opt_in,is_friend)
   VALUES(c.org_id,c.id,f.line_channel_id,'linked',i.id,'vendor',clock_timestamp(),clock_timestamp(),false,false) RETURNING id INTO lid;
  first_binding:=true;
 END IF;
 -- Every account this gateway creates is management-visible, not only a new identity/link.
 -- MGT-136-AC6 (OQ-119 = A): a relink is its own event; the first-ever link keeps 'line_first_binding'.
 IF relinked THEN
  INSERT INTO app.b026_vendor_link_events(org_id,job_id,contact_id,user_id,actor_id,reason)
   VALUES(c.org_id,j.id,c.id,actor,actor,'line_relink');
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
   VALUES(c.org_id,actor,'app','contacts',c.id,'update','vendor_line_relink',jsonb_build_object('identityId',i.id,'jobId',j.id));
 ELSIF first_binding OR created THEN
  INSERT INTO app.b026_vendor_link_events(org_id,job_id,contact_id,user_id,actor_id,reason)
   VALUES(c.org_id,j.id,c.id,actor,actor,'line_first_binding');
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
   VALUES(c.org_id,actor,'app','contacts',c.id,'update','vendor_line_first_binding',jsonb_build_object('identityId',i.id,'jobId',j.id));
 END IF;
 INSERT INTO app.b101_vendor_confirmations(flow_id,org_id,contact_id,user_id,identity_id,link_id)
  VALUES(f.id,c.org_id,c.id,actor,i.id,lid);
 UPDATE app.b033_line_flows SET consumed_at=clock_timestamp() WHERE id=f.id;
 RETURN jsonb_build_object('userId',actor,'identityId',i.id);
END $$;

COMMIT;
