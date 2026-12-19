BEGIN;
-- PLT-55 AC10/12: reuse the PR 1 self-identity resolver; no client contact/role inputs.
CREATE FUNCTION app.b120_self_channels(p_hash text,p_org uuid,p_persona text,p_agree boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE who record; channel uuid; link record; profile record; basic text;
BEGIN
 SELECT * INTO STRICT who FROM app.b120_self_preferences_identity(p_hash,p_org,p_persona);
 channel:=app.b033_selected_channel(p_org);
 SELECT c.email::text,c.phone_e164,o.name INTO STRICT profile
 FROM public.contacts c JOIN public.organizations o ON o.id=c.org_id
 WHERE c.org_id=p_org AND c.id=who.contact;
 SELECT l.id,l.notification_opt_in,(l.is_friend AND i.friend_state) AS friend
 INTO link FROM public.line_account_links l
 JOIN app.b033_line_identities i ON i.id=l.login_identity_id AND i.line_channel_id=l.line_channel_id
 WHERE l.org_id=p_org AND l.contact_id=who.contact AND l.line_channel_id=channel
 AND coalesce(l.persona,i.persona)=p_persona AND i.user_id=who.actor
 AND l.status='linked' AND l.unlinked_at IS NULL AND l.identity_verified_at IS NOT NULL
 AND i.status='linked' AND i.unlinked_at IS NULL
 FOR UPDATE OF l;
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
