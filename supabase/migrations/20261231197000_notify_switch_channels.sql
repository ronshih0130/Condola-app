BEGIN;
-- Read-only channel requests share the identity checks without row locks.
CREATE FUNCTION app.b120_self_channel_identity(p_hash text,p_org uuid,p_persona text,p_lock boolean)
RETURNS TABLE(actor uuid,contact uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE sid uuid; ctx app.session_contexts;
BEGIN
 IF p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' OR p_org IS NULL
    OR p_persona IS NULL OR p_persona NOT IN ('tenant','owner','vendor') THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 IF p_lock THEN
  SELECT s.user_id,s.id INTO actor,sid FROM public.auth_sessions s
  WHERE s.token_hash=p_hash AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
  FOR SHARE;
 ELSE
  SELECT s.user_id,s.id INTO actor,sid FROM public.auth_sessions s
  WHERE s.token_hash=p_hash AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp();
 END IF;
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
 IF p_lock THEN
  SELECT x.* INTO ctx FROM app.session_contexts x WHERE x.session_id=sid FOR SHARE NOWAIT;
 ELSE
  SELECT x.* INTO ctx FROM app.session_contexts x WHERE x.session_id=sid;
 END IF;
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
   IF NOT app.b026_accounts_enabled(p_org) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
   END IF;
   IF p_lock THEN
    IF app.b026_account_actor(p_hash) IS DISTINCT FROM actor THEN
     RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
    END IF;
   ELSIF NOT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=actor AND u.email_confirmed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
   END IF;
   IF p_lock THEN
    SELECT c.id INTO STRICT contact FROM public.contacts c
    JOIN app.b026_vendor_accounts a ON a.org_id=c.org_id AND a.contact_id=c.id
    WHERE c.org_id=p_org AND c.is_vendor AND c.archived_at IS NULL AND a.user_id=actor
    AND (c.user_id IS NULL OR c.user_id=actor)
    FOR UPDATE OF c FOR SHARE OF a;
   ELSE
    SELECT c.id INTO STRICT contact FROM public.contacts c
    JOIN app.b026_vendor_accounts a ON a.org_id=c.org_id AND a.contact_id=c.id
    WHERE c.org_id=p_org AND c.is_vendor AND c.archived_at IS NULL AND a.user_id=actor
    AND (c.user_id IS NULL OR c.user_id=actor);
   END IF;
  ELSE
   IF p_lock THEN
    SELECT c.id INTO STRICT contact FROM public.contacts c
    WHERE c.org_id=p_org AND c.user_id=actor AND c.archived_at IS NULL
    AND CASE p_persona WHEN 'tenant' THEN c.is_tenant ELSE c.is_owner END
    FOR UPDATE OF c;
   ELSE
    SELECT c.id INTO STRICT contact FROM public.contacts c
    WHERE c.org_id=p_org AND c.user_id=actor AND c.archived_at IS NULL
    AND CASE p_persona WHEN 'tenant' THEN c.is_tenant ELSE c.is_owner END;
   END IF;
  END IF;
 EXCEPTION WHEN no_data_found OR too_many_rows THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END;
 IF app.b033_contact_user(p_org,contact,p_persona) IS DISTINCT FROM actor THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 RETURN NEXT;
END $$;
CREATE OR REPLACE FUNCTION app.b120_self_preferences_identity(p_hash text,p_org uuid,p_persona text)
RETURNS TABLE(actor uuid,contact uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT * FROM app.b120_self_channel_identity(p_hash,p_org,p_persona,true)
$$;
REVOKE ALL ON FUNCTION app.b120_self_channel_identity(text,uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION app.b120_self_preferences_identity(text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
-- PLT-55 AC10/12: reuse the PR 1 self-identity resolver; no client contact/role inputs.
CREATE FUNCTION app.b120_self_channels(p_hash text,p_org uuid,p_persona text,p_agree boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE who record; channel uuid; link record; profile record; basic text;
BEGIN
 SELECT * INTO STRICT who FROM app.b120_self_channel_identity(p_hash,p_org,p_persona,p_agree);
 channel:=app.b033_selected_channel(p_org);
 SELECT c.email::text,c.phone_e164,o.name INTO STRICT profile
 FROM public.contacts c JOIN public.organizations o ON o.id=c.org_id
 WHERE c.org_id=p_org AND c.id=who.contact;
 IF p_agree THEN
  SELECT l.id,l.notification_opt_in,(l.is_friend AND i.friend_state) AS friend
  INTO link FROM public.line_account_links l
  JOIN app.b033_line_identities i ON i.id=l.login_identity_id AND i.line_channel_id=l.line_channel_id
  WHERE l.org_id=p_org AND l.contact_id=who.contact AND l.line_channel_id=channel
  AND coalesce(l.persona,i.persona)=p_persona AND i.user_id=who.actor
  AND l.status='linked' AND l.unlinked_at IS NULL AND l.identity_verified_at IS NOT NULL
  AND i.status='linked' AND i.unlinked_at IS NULL
  FOR UPDATE OF l;
 ELSE
  SELECT l.id,l.notification_opt_in,(l.is_friend AND i.friend_state) AS friend
  INTO link FROM public.line_account_links l
  JOIN app.b033_line_identities i ON i.id=l.login_identity_id AND i.line_channel_id=l.line_channel_id
  WHERE l.org_id=p_org AND l.contact_id=who.contact AND l.line_channel_id=channel
  AND coalesce(l.persona,i.persona)=p_persona AND i.user_id=who.actor
  AND l.status='linked' AND l.unlinked_at IS NULL AND l.identity_verified_at IS NOT NULL
  AND i.status='linked' AND i.unlinked_at IS NULL;
 END IF;
 IF p_agree THEN
  IF p_persona<>'vendor' OR link.id IS NULL THEN
   RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
  END IF;
  IF NOT link.notification_opt_in THEN
   UPDATE public.line_account_links SET notification_opt_in=true,consented_at=clock_timestamp(),
    consent_text_key='line.notification.vendor.v1' WHERE id=link.id AND org_id=p_org;
   link.notification_opt_in:=true;
  END IF;
 END IF;
 SELECT oa_basic_id INTO basic FROM public.line_channels WHERE id=channel;
 RETURN jsonb_build_object('email',profile.email,'phone',
  CASE WHEN profile.phone_e164 ~ '^\+8869[0-9]{8}$' THEN '0'||substr(profile.phone_e164,5,3)||'-***-'||right(profile.phone_e164,3)
       WHEN profile.phone_e164 IS NOT NULL THEN '***-***-'||right(profile.phone_e164,3) END,
  'company',profile.name,'orgId',p_org,'line',CASE WHEN link.id IS NULL THEN 'unlinked'
   WHEN p_persona='vendor' AND NOT link.notification_opt_in THEN 'notAgreed'
   WHEN NOT link.friend THEN 'notFriend' ELSE 'linked' END,
  'friendId',basic);
END $$;
REVOKE ALL ON FUNCTION app.b120_self_channels(text,uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b120_self_channels(text,uuid,text,boolean) TO service_role;
COMMIT;
