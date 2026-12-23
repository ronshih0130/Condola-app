-- PLT-55: whether somebody is a friend of the official account came only from LINE's follow and unfollow events, and
-- those are kept only for a linked person. Who added the account before joining stayed "not a friend" for good.
-- After a join or a LINE sign-in the server now asks LINE once, and only a clear yes is written. No backfill, no send.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

INSERT INTO public.platform_settings(key,value) VALUES
 ('line_friend_check','{"enabled":false,"allowed_org_ids":[],"prompt":false}') ON CONFLICT(key) DO NOTHING;

-- The day LINE last answered yes when asked. friend_state_at alone can't tell that from a follow event.
ALTER TABLE app.b033_line_identities ADD COLUMN line_answered_at timestamptz;

-- Both switches of one company. Missing or malformed is off.
CREATE FUNCTION app.line_friend_check_on(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (
  SELECT 1 FROM public.organizations o JOIN public.platform_settings s ON s.key='line_friend_check'
  WHERE o.id=p_org AND o.feature_flags->'line_friend_check'='true'::jsonb AND s.value->'enabled'='true'::jsonb
   AND jsonb_typeof(s.value->'allowed_org_ids')='array' AND s.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))
$$;

-- Worth asking LINE: the person is linked here, and nothing says yet that messages can reach them.
CREATE FUNCTION app.line_friend_unknown(p_org uuid,p_channel uuid,p_identity_hash text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.line_friend_check_on(p_org) AND EXISTS (
  SELECT 1 FROM app.b033_line_identities i
  JOIN public.line_account_links l ON l.login_identity_id=i.id AND l.line_channel_id=i.line_channel_id
  WHERE i.line_channel_id=p_channel AND i.provider_user_hash=p_identity_hash AND i.status='linked' AND i.unlinked_at IS NULL
   AND l.org_id=p_org AND l.status='linked' AND l.unlinked_at IS NULL
   AND NOT (i.friend_state AND l.is_friend))
$$;

-- LINE answered with the person's profile. p_checked_at is taken before the question, so an unfollow event that came in
-- between, or comes later, wins. Same rows and same order of locks as app.b033_webhook_record.
CREATE FUNCTION app.line_friend_confirmed(p_channel uuid,p_identity_hash text,p_checked_at timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE v_identity uuid;
BEGIN
 IF p_channel IS NULL OR p_identity_hash IS NULL OR p_checked_at IS NULL
  OR p_checked_at<clock_timestamp()-interval '5 minutes' OR p_checked_at>clock_timestamp()+interval '1 minute' THEN RETURN false; END IF;
 PERFORM app.lock_line_owner('line',p_identity_hash);
 UPDATE app.b033_line_identities SET friend_state=true,friend_state_at=p_checked_at,line_answered_at=p_checked_at
  WHERE line_channel_id=p_channel AND provider_user_hash=p_identity_hash AND status='linked' AND unlinked_at IS NULL
   AND (friend_state_at IS NULL OR friend_state_at<p_checked_at)
  RETURNING id INTO v_identity;
 IF v_identity IS NULL THEN RETURN false; END IF;
 UPDATE public.line_account_links SET is_friend=true,friend_event_at=p_checked_at,friend_event_id=NULL
  WHERE login_identity_id=v_identity AND line_channel_id=p_channel AND status='linked' AND unlinked_at IS NULL
   AND (friend_event_at IS NULL OR friend_event_at<p_checked_at);
 RETURN true;
END $$;

REVOKE ALL ON FUNCTION app.line_friend_check_on(uuid),app.line_friend_unknown(uuid,uuid,text),
 app.line_friend_confirmed(uuid,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.line_friend_check_on(uuid),app.line_friend_unknown(uuid,uuid,text),
 app.line_friend_confirmed(uuid,text,timestamptz) TO service_role;
COMMIT;
