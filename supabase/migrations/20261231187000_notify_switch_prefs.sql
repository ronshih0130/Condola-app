BEGIN;
-- PLT-55-AC8/9/11/13: the contact, not the account or LINE link, owns the pair.
-- Only account session hashes are accepted. No caller-supplied contact or actor.
CREATE FUNCTION app.b120_self_preferences_identity(p_hash text,p_org uuid,p_persona text)
RETURNS TABLE(actor uuid,contact uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE sid uuid; ctx app.session_contexts;
BEGIN
 IF p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' OR p_org IS NULL
    OR p_persona IS NULL OR p_persona NOT IN ('tenant','owner','vendor') THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 SELECT s.user_id,s.id INTO actor,sid FROM public.auth_sessions s
 WHERE s.token_hash=p_hash AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
 FOR SHARE;
 IF actor IS NULL OR EXISTS(SELECT 1 FROM public.org_members m
    WHERE m.org_id=p_org AND m.user_id=actor AND m.status='active')
 OR NOT EXISTS(SELECT 1 FROM (
    SELECT k.terms_version,k.privacy_version FROM public.consents k WHERE k.user_id=actor
    ORDER BY k.recorded_at DESC,k.id DESC LIMIT 1
 ) latest WHERE latest.terms_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
 AND latest.privacy_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
 AND latest.terms_version>='2026-10-22' AND latest.privacy_version>='2026-10-22') THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 -- A switched/LINE context, when present, is an additional binding. Legacy
 -- account sessions continue through their validated contact mapping.
 SELECT x.* INTO ctx FROM app.session_contexts x WHERE x.session_id=sid FOR SHARE NOWAIT;
 IF FOUND AND (ctx.revoked_at IS NOT NULL OR ctx.user_id IS DISTINCT FROM actor
    OR ctx.org_id IS DISTINCT FROM p_org OR ctx.active_role IS DISTINCT FROM p_persona
    OR ctx.unit_id IS NOT NULL OR ctx.lease_id IS NOT NULL
    OR (ctx.auth_method='line' AND NOT EXISTS (
      SELECT 1 FROM app.line_identity_owners o WHERE o.id=ctx.owner_id AND o.state='active'
      AND o.principal_snapshot=actor AND o.live_user_id=actor AND o.generation=ctx.owner_generation
    ))) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 -- Lock the binding and serialize first writes, including when the preference row is absent.
 -- Ambiguous account identities cannot silently select another contact.
 BEGIN
  IF p_persona='vendor' THEN
   IF app.b026_account_actor(p_hash) IS DISTINCT FROM actor OR NOT app.b026_accounts_enabled(p_org) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
   END IF;
   SELECT c.id INTO STRICT contact FROM public.contacts c
   JOIN app.b026_vendor_accounts a ON a.org_id=c.org_id AND a.contact_id=c.id
   WHERE c.org_id=p_org AND c.is_vendor AND c.archived_at IS NULL AND a.user_id=actor
   AND (c.user_id IS NULL OR c.user_id=actor)
   FOR UPDATE OF c FOR SHARE OF a;
  ELSE
   SELECT c.id INTO STRICT contact FROM public.contacts c
   WHERE c.org_id=p_org AND c.user_id=actor AND c.archived_at IS NULL
   AND CASE p_persona WHEN 'tenant' THEN c.is_tenant ELSE c.is_owner END
   FOR UPDATE OF c;
  END IF;
 EXCEPTION WHEN no_data_found OR too_many_rows THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END;
 IF app.b033_contact_user(p_org,contact,p_persona) IS DISTINCT FROM actor THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 RETURN NEXT;
END $$;

CREATE FUNCTION app.b120_self_preferences_read(p_hash text,p_org uuid,p_persona text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE i record; pref app.b120_handoff_preferences;
BEGIN
 SELECT * INTO STRICT i FROM app.b120_self_preferences_identity(p_hash,p_org,p_persona);
 SELECT * INTO pref FROM app.b120_handoff_preferences p
 WHERE p.org_id=p_org AND p.persona=p_persona AND p.contact_id=i.contact;
 RETURN jsonb_build_object('handoffAction',coalesce(pref.handoff_action,true),
                           'handoffResult',coalesce(pref.handoff_result,true));
END $$;

CREATE FUNCTION app.b120_self_preferences_patch(p_hash text,p_org uuid,p_persona text,
 p_action boolean,p_result boolean,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE i record; pref app.b120_handoff_preferences; old_action boolean; old_result boolean;
 new_action boolean; new_result boolean; col text; old_value boolean; new_value boolean;
BEGIN
 IF (p_action IS NULL AND p_result IS NULL) OR p_request IS NULL THEN
  RAISE EXCEPTION 'Invalid preference patch' USING ERRCODE='22023';
 END IF;
 SELECT * INTO STRICT i FROM app.b120_self_preferences_identity(p_hash,p_org,p_persona);
 SELECT * INTO pref FROM app.b120_handoff_preferences p
 WHERE p.org_id=p_org AND p.persona=p_persona AND p.contact_id=i.contact FOR UPDATE;
 old_action:=coalesce(pref.handoff_action,true);
 old_result:=coalesce(pref.handoff_result,true);
 new_action:=coalesce(p_action,old_action);
 new_result:=coalesce(p_result,old_result);
 IF ROW(old_action,old_result) IS DISTINCT FROM ROW(new_action,new_result) THEN
  INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_action,handoff_result)
  VALUES(p_org,p_persona,i.contact,i.actor,new_action,new_result)
  ON CONFLICT(org_id,persona,contact_id) DO UPDATE SET
   principal_id=excluded.principal_id,handoff_action=excluded.handoff_action,handoff_result=excluded.handoff_result;
  -- Explicit projection: one receipt per changed switch, no contact/profile snapshot or credential.
  FOR col,old_value,new_value IN SELECT * FROM (VALUES
    ('handoff_action',old_action,new_action),('handoff_result',old_result,new_result)
  ) changes(field,before_value,after_value) WHERE before_value IS DISTINCT FROM after_value LOOP
   INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,
    old_row,new_row,changed_cols,request_id,occurred_at)
   VALUES(p_org,i.actor,p_persona,'b120_handoff_preferences',i.contact::text,'update','notification_preference_changed',
    jsonb_build_object(col,old_value),jsonb_build_object(col,new_value),ARRAY[col],p_request::text,clock_timestamp());
  END LOOP;
 END IF;
 RETURN jsonb_build_object('handoffAction',new_action,'handoffResult',new_result);
END $$;
REVOKE ALL ON FUNCTION app.b120_self_preferences_identity(text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION app.b120_self_preferences_read(text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION app.b120_self_preferences_patch(text,uuid,text,boolean,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b120_self_preferences_read(text,uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION app.b120_self_preferences_patch(text,uuid,text,boolean,boolean,uuid) TO service_role;
COMMIT;
