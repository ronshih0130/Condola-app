-- B-041 S-a2.3; PLT-34; PR-100 a/a; design r3 §3 (one lock and DB ownership enforcement), §8.2, §10.
-- One provider lock and owner guards in the EXISTING LINE writers. No visible behaviour change while
-- owner adoption stays OFF: with no app.line_identity_owners row (all legacy and current data) every
-- gateway result is exactly today's, and legacy traffic creates no owners. No flag, grant, data or
-- outbound change. Every redefinition below is CREATE OR REPLACE from the newest merged body (named
-- above each), changed ONLY by the marked B-041 lines; b041-sa2-3-line-writers.test.ts proves that.
-- Provider namespace: 'line'. The provider-user hash already binds the LINE provider id
-- (HMAC over [provider_id, sub]), so ('line', hash) is the canonical identity key, as the old hash-only
-- B-101 key (seed 101) was; it also serializes every channel, as the old channel+hash key (seed 33) did
-- per channel. Seeds 33/101 for provider identities are retired; seed 33 claim locks are unrelated.
-- LOCK ORDER: canonical owner lock -> org_members row -> principal -> owner row -> target rows
-- (S-a2.1/S-a2.2 headers). B-101 keeps its reviewed entry (flow, org admission) before the canonical
-- lock; it locks no org_members row, and every lock it takes after the canonical lock that another
-- writer could hold in the opposite order is NOWAIT (contact, ticket/jobs, principal): a 55P03 is a
-- whole-transaction retry, never swallowed. The principal is never locked before a member row.
-- Row-held rule: the line_account_links guard holds its row on UPDATE, so it never waits there.
-- CREATE OR REPLACE FUNCTION and CREATE TRIGGER (SHARE ROW EXCLUSIVE on public.line_account_links)
-- share one bounded lock_timeout. On contention, abort and retry later; never terminate sessions.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Owner gate for gateways that already hold app.lock_line_owner(p_provider,p_hash): absence of an
-- owner row is protected by that lock. No owner row: return (legacy). Otherwise the exact active
-- owner of p_user at the flow's proof generation, and the flow's owner id, or one opaque P0033.
CREATE FUNCTION app.line_owner_gate(p_provider text,p_hash text,p_user uuid,p_owner uuid,p_generation bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM app.line_identity_owners WHERE provider_namespace=p_provider AND provider_user_hash=p_hash) THEN
  RETURN;
 END IF;
 IF app.require_active_line_owner(p_provider,p_hash,p_user,p_generation) IS DISTINCT FROM p_owner THEN
  RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033';
 END IF;
END $$;
REVOKE ALL ON FUNCTION app.line_owner_gate(text,text,uuid,uuid,bigint) FROM PUBLIC,anon,authenticated,service_role;

-- b033_link: rebuilt from 20261107050000_b033_line_login_link.sql
CREATE OR REPLACE FUNCTION app.b033_link(p_flow uuid,p_hash text,p_user uuid,p_consent text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE f app.b033_line_flows%ROWTYPE; ident app.b033_line_identities%ROWTYPE; link public.line_account_links%ROWTYPE; lid uuid;
BEGIN
 SELECT * INTO f FROM app.b033_line_flows WHERE id=p_flow FOR UPDATE;
 IF NOT FOUND OR f.kind NOT IN ('bind','invite') OR f.verified_hash IS DISTINCT FROM p_hash
  OR f.expires_at<=clock_timestamp() OR f.consumed_at IS NOT NULL OR f.attempts>5 THEN
  RAISE EXCEPTION 'already_consumed' USING ERRCODE='P0033'; END IF;
 PERFORM 1 FROM public.contacts WHERE org_id=f.org_id AND id=f.contact_id FOR UPDATE;
 IF app.b033_portal_enabled(f.org_id,f.persona) IS NOT TRUE
  OR app.b033_selected_channel(f.org_id) IS DISTINCT FROM f.line_channel_id
  OR app.b033_contact_user(f.org_id,f.contact_id,f.persona) IS DISTINCT FROM p_user THEN
  RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 IF p_consent IS NULL OR p_consent<>'line.binding.v1' THEN RAISE EXCEPTION 'consent_required' USING ERRCODE='P0033'; END IF;
 -- B-041 S-a2.3: the one canonical provider/hash lock, then the owner gate (no owner row: unchanged).
 PERFORM app.lock_line_owner('line',p_hash);
 PERFORM app.line_owner_gate('line',p_hash,p_user,f.b041_owner_id,f.b041_owner_generation);
 SELECT * INTO ident FROM app.b033_line_identities WHERE line_channel_id=f.line_channel_id AND provider_user_hash=p_hash FOR UPDATE;
 IF FOUND AND (ident.user_id<>p_user OR ident.status<>'linked') THEN
  RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;
 IF ident.id IS NULL THEN
  INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona)
   VALUES(f.line_channel_id,p_hash,p_user,f.persona) RETURNING * INTO ident;
 END IF;
 SELECT * INTO link FROM public.line_account_links WHERE contact_id=f.contact_id AND line_channel_id=f.line_channel_id
  AND status IN ('pending','linked') FOR UPDATE;
 IF FOUND AND (link.login_identity_id IS DISTINCT FROM ident.id OR link.persona IS DISTINCT FROM f.persona) THEN
  RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;
 IF link.id IS NULL THEN
  INSERT INTO public.line_account_links(org_id,contact_id,line_channel_id,status,invitation_id,login_identity_id,
   persona,identity_verified_at,linked_at,consented_at,consent_text_key,notification_opt_in,is_friend)
  VALUES(f.org_id,f.contact_id,f.line_channel_id,'linked',f.invitation_id,ident.id,f.persona,now(),now(),now(),p_consent,true,ident.friend_state)
  RETURNING id INTO lid;
 ELSE lid:=link.id;
 END IF;
 RETURN lid;
END $$;

-- b101_match: rebuilt from 20261121120000_mgt136_line_relink_event.sql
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
 -- B-041 S-a2.3: one canonical provider/hash lock serializes B101 and B033 across channels.
 PERFORM app.lock_line_owner('line',f.verified_hash);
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
 -- B-041 S-a2.3: an adopted identity needs its exact active owner before any mutation (no owner row: unchanged).
 PERFORM app.line_owner_gate('line',f.verified_hash,actor,f.b041_owner_id,f.b041_owner_generation);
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

-- b101_review: rebuilt from 20261115180000_b101_vendor_line_match.sql
CREATE OR REPLACE FUNCTION app.b101_review(p_flow uuid,p_env_v2 boolean,p_action text,p_job uuid DEFAULT NULL,p_snapshot text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE f app.b033_line_flows; r app.b101_vendor_confirmations; i app.b033_line_identities;
 j public.repair_vendor_jobs; candidate uuid; visible uuid[]; jobs jsonb;
BEGIN
 SELECT * INTO f FROM app.b033_line_flows WHERE id=p_flow FOR UPDATE;
 IF NOT FOUND OR f.return_path<>'/v/link' OR f.expires_at<=clock_timestamp() OR f.verified_hash IS NULL
 THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 PERFORM app.b101_lock(f.org_id,p_env_v2);
 SELECT * INTO r FROM app.b101_vendor_confirmations WHERE flow_id=f.id FOR UPDATE;
 IF NOT FOUND OR r.closed_at IS NOT NULL THEN RAISE EXCEPTION 'already_consumed' USING ERRCODE='P0033'; END IF;
 -- B-041 S-a2.3: the one canonical provider/hash lock.
 PERFORM app.lock_line_owner('line',f.verified_hash);
 SELECT * INTO i FROM app.b033_line_identities WHERE id=r.identity_id FOR SHARE;
 PERFORM 1 FROM auth.users WHERE id=r.user_id FOR UPDATE NOWAIT;
 PERFORM 1 FROM public.contacts c JOIN app.b026_vendor_accounts a ON a.org_id=c.org_id AND a.contact_id=c.id
  JOIN public.line_account_links l ON l.id=r.link_id
  WHERE c.org_id=r.org_id AND c.id=r.contact_id AND c.is_vendor AND NOT c.is_tenant AND NOT c.is_owner AND c.archived_at IS NULL
  AND (c.user_id IS NULL OR c.user_id=r.user_id) AND a.user_id=r.user_id AND a.line_identity_id=i.id
  AND l.login_identity_id=i.id AND l.org_id=c.org_id AND l.contact_id=c.id AND l.persona='vendor' AND l.status='linked' AND l.unlinked_at IS NULL
  FOR SHARE OF c,a,l NOWAIT;
 IF NOT FOUND OR i.status<>'linked' OR i.unlinked_at IS NOT NULL OR i.user_id IS DISTINCT FROM r.user_id
 OR i.provider_user_hash IS DISTINCT FROM f.verified_hash OR i.line_channel_id IS DISTINCT FROM f.line_channel_id
 OR app.b033_selected_channel(r.org_id) IS DISTINCT FROM f.line_channel_id
 OR NOT app.b101_vendor_only(r.user_id,r.org_id,r.contact_id)
 THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 IF p_action NOT IN ('list','remove','confirm','skip') THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 -- Freeze only the IDs actually displayed; new arrivals wait for a new sign-in.
 IF p_action='list' AND r.candidate_ids IS NULL THEN
  SELECT coalesce(array_agg(x.id ORDER BY x.id),'{}') INTO r.candidate_ids
  FROM public.repair_vendor_jobs x JOIN public.maintenance_tickets t ON t.org_id=x.org_id AND t.id=x.ticket_id
  WHERE x.org_id=r.org_id AND x.vendor_contact_id=r.contact_id AND t.assigned_vendor_contact_id=r.contact_id
   AND x.active AND x.revoked_at IS NULL AND x.expires_at>clock_timestamp() AND x.sharing_approved_at IS NOT NULL
   AND x.scope='case_collaboration' AND t.status::text NOT IN ('closed','cancelled')
   AND NOT EXISTS(SELECT 1 FROM app.b026_vendor_job_accounts a WHERE a.job_id=x.id);
  UPDATE app.b101_vendor_confirmations SET candidate_ids=r.candidate_ids WHERE flow_id=f.id;
 END IF;
 IF p_action IN ('remove','confirm') AND (r.candidate_ids IS NULL OR p_snapshot IS NULL OR p_snapshot IS DISTINCT FROM
  pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(f.id::text||':'||array_to_string(r.candidate_ids,','),'UTF8')),'hex'))
 THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 IF r.candidate_ids IS NULL OR (p_action='remove' AND (p_job IS NULL OR NOT p_job=ANY(r.candidate_ids)))
 OR (p_action='skip' AND (p_job IS NOT NULL OR cardinality(r.candidate_ids)<>0))
 THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 -- Nothing was shown, so nothing is confirmed: no job link, no line_confirmed event, only this flow's review closes.
 IF p_action='skip' THEN
  UPDATE app.b101_vendor_confirmations SET closed_at=clock_timestamp() WHERE flow_id=f.id;
  RETURN jsonb_build_object('jobs','[]'::jsonb,'userId',r.user_id,'identityId',r.identity_id,'orgId',r.org_id);
 END IF;
 visible:='{}'; jobs:='[]';
 FOR candidate IN SELECT unnest(r.candidate_ids) ORDER BY 1 LOOP
  SELECT * INTO j FROM public.repair_vendor_jobs WHERE id=candidate AND org_id=r.org_id;
  PERFORM 1 FROM public.maintenance_tickets WHERE id=j.ticket_id AND org_id=r.org_id FOR UPDATE NOWAIT;
  PERFORM 1 FROM public.repair_vendor_jobs WHERE ticket_id=j.ticket_id AND org_id=r.org_id ORDER BY id FOR UPDATE NOWAIT;
  SELECT x.* INTO j FROM public.repair_vendor_jobs x JOIN public.maintenance_tickets t ON t.id=x.ticket_id AND t.org_id=x.org_id
   WHERE x.id=candidate AND x.org_id=r.org_id AND x.vendor_contact_id=r.contact_id AND t.assigned_vendor_contact_id=r.contact_id
   AND x.active AND x.revoked_at IS NULL AND x.expires_at>clock_timestamp() AND x.sharing_approved_at IS NOT NULL
   AND x.scope='case_collaboration' AND t.status::text NOT IN ('closed','cancelled')
   AND NOT EXISTS(SELECT 1 FROM app.b026_vendor_job_accounts a WHERE a.job_id=x.id);
  IF NOT FOUND THEN
   IF p_action='remove' AND candidate=p_job THEN RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
   CONTINUE;
  END IF;
  IF p_action='remove' AND candidate=p_job THEN
   INSERT INTO app.b026_vendor_job_accounts(job_id,org_id,contact_id,user_id,manual) VALUES(j.id,r.org_id,r.contact_id,NULL,true);
   INSERT INTO app.b026_vendor_link_events(org_id,job_id,contact_id,user_id,actor_id,reason) VALUES(r.org_id,j.id,r.contact_id,NULL,r.user_id,'vendor_not_mine');
  ELSIF p_action='confirm' THEN
   INSERT INTO app.b026_vendor_job_accounts(job_id,org_id,contact_id,user_id) VALUES(j.id,r.org_id,r.contact_id,r.user_id);
   INSERT INTO app.b026_vendor_link_events(org_id,job_id,contact_id,user_id,actor_id,reason) VALUES(r.org_id,j.id,r.contact_id,r.user_id,r.user_id,'line_confirmed');
  ELSE
   visible:=array_append(visible,j.id);
   jobs:=jobs||jsonb_build_array(jsonb_build_object('id',j.id,'description',j.shared_description));
  END IF;
 END LOOP;
 UPDATE app.b101_vendor_confirmations SET candidate_ids=visible,
  closed_at=CASE WHEN p_action='confirm' THEN clock_timestamp() ELSE NULL END WHERE flow_id=f.id;
 RETURN jsonb_build_object('jobs',jobs,'userId',r.user_id,'identityId',r.identity_id,'orgId',r.org_id,
  'snapshot',pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(f.id::text||':'||array_to_string(visible,','),'UTF8')),'hex'));
END $$;

-- b033_liff_remember: rebuilt from 20261128120000_line_one_liff.sql
CREATE OR REPLACE FUNCTION app.b033_liff_remember(p_session_hash text,p_flow uuid,p_identity uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='3s' SET statement_timeout='8s' AS $$
DECLARE v_flow app.b033_line_flows%ROWTYPE; v_session public.auth_sessions%ROWTYPE;
BEGIN
 SELECT f.* INTO v_flow FROM app.b033_line_flows f WHERE f.id=p_flow AND f.entry_unified AND f.kind<>'esign_identity';
 IF NOT FOUND OR v_flow.verified_hash IS NULL OR v_flow.expires_at<=clock_timestamp() THEN
  RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 -- B-041 S-a2.3: projection writer under the canonical provider/hash lock.
 PERFORM app.lock_line_owner('line',v_flow.verified_hash);
 SELECT s.* INTO v_session FROM public.auth_sessions s WHERE s.token_hash=p_session_hash
  AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp();
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM app.b033_liff_bound(v_flow.line_channel_id,v_flow.verified_hash) ctx
  WHERE ctx.identity_id=p_identity AND ctx.user_id=v_session.user_id AND ctx.org_id=v_flow.org_id AND ctx.persona=v_flow.persona)
  OR (v_flow.entry_identity_id IS NOT NULL AND v_flow.entry_identity_id<>p_identity) THEN
  RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 -- B-041 S-a2.3: an adopted identity needs its exact active owner (no owner row: unchanged).
 PERFORM app.line_owner_gate('line',v_flow.verified_hash,v_session.user_id,v_flow.b041_owner_id,v_flow.b041_owner_generation);
 INSERT INTO app.b033_liff_preferences(identity_id,org_id,persona,show_switch)
 VALUES(p_identity,v_flow.org_id,v_flow.persona,v_flow.entry_show_switch)
 ON CONFLICT(identity_id) DO UPDATE SET org_id=excluded.org_id,persona=excluded.persona,
  show_switch=excluded.show_switch,updated_at=clock_timestamp();
 INSERT INTO app.b033_line_sessions(session_id,identity_id,flow_id) VALUES(v_session.id,p_identity,p_flow)
 ON CONFLICT(session_id) DO UPDATE SET identity_id=excluded.identity_id,flow_id=excluded.flow_id;
END $$;

-- line_account_links projection guard (defense in depth, §3): an INSERT, a reactivation or a
-- retarget of a link carrying a verified LINE identity takes the canonical lock, and if that
-- identity's hash has an owner row it must be the active owner of the identity's principal.
-- No owner row: unchanged. Historical deactivation and friend-state updates are not guarded.
CREATE FUNCTION app.line_link_owner_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE ident record; o record;
BEGIN
 IF NEW.login_identity_id IS NULL THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' AND NOT (
   (OLD.status::text IN ('unlinked','blocked') AND NEW.status::text IN ('pending','linked'))
   OR (OLD.unlinked_at IS NOT NULL AND NEW.unlinked_at IS NULL)
   OR ROW(NEW.login_identity_id,NEW.contact_id,NEW.org_id,NEW.line_channel_id,NEW.persona)
      IS DISTINCT FROM ROW(OLD.login_identity_id,OLD.contact_id,OLD.org_id,OLD.line_channel_id,OLD.persona)) THEN
  RETURN NEW;
 END IF;
 SELECT provider_user_hash,user_id INTO ident FROM app.b033_line_identities WHERE id=NEW.login_identity_id;
 IF NOT FOUND THEN RETURN NEW; END IF; -- the foreign key rejects it
 IF TG_OP='INSERT' THEN
  PERFORM app.lock_line_owner('line',ident.provider_user_hash);
  SELECT state,principal_snapshot,live_user_id INTO o FROM app.line_identity_owners
   WHERE provider_namespace='line' AND provider_user_hash=ident.provider_user_hash FOR SHARE;
 ELSE
  IF NOT pg_try_advisory_xact_lock(app.line_owner_lock_key('line',ident.provider_user_hash)) THEN
   RAISE EXCEPTION 'B041 link lock busy' USING ERRCODE='55P03';
  END IF;
  SELECT state,principal_snapshot,live_user_id INTO o FROM app.line_identity_owners
   WHERE provider_namespace='line' AND provider_user_hash=ident.provider_user_hash FOR SHARE NOWAIT;
 END IF;
 IF FOUND AND (o.state<>'active' OR o.principal_snapshot<>ident.user_id OR o.live_user_id IS DISTINCT FROM ident.user_id) THEN
  RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.line_link_owner_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER line_link_owner_guard BEFORE INSERT OR UPDATE ON public.line_account_links
 FOR EACH ROW EXECUTE FUNCTION app.line_link_owner_guard();

COMMIT;
