-- PLT-69: from when on the helper reads a person's words. One rule, in one place: the group was told about the AI service, and
-- the person's own newest choice, if they ever made one, is not 「改用自行填寫」. What counts is the later of the notice and
-- that newest yes, whichever notice version it was given for. A message is read when LINE dates it at least 2 seconds later:
-- LINE's clock and this one are two clocks, and LINE's times have whole milliseconds. LINE keeps a message's time when it
-- delivers it late or again, so nothing written before that moment is read. Same signature, owner and grants; no row changes.
-- No page offers the choice, so signed-in people can no longer execute its gateway; the rows and the function stay.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $$
BEGIN
 IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid='app.helper_reads_from(uuid,uuid,text)'::regprocedure) IS DISTINCT FROM '1fd2c875a65dd8d30f47f62196bcd42f' THEN
  RAISE EXCEPTION 'helper reads from: the function is not the one of 20261231235540' USING ERRCODE='23514'; END IF;
END $$;

CREATE OR REPLACE FUNCTION app.helper_reads_from(p_setup uuid,p_user uuid,p_version text) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN app.helper_declined(s.org_id,p_user) THEN NULL
   -- Not declined, so the newest choice, if there is one, is a yes. greatest() ignores a missing one.
   WHEN s.ai_told_version=p_version THEN greatest(s.ai_told_at,(SELECT max(c.created_at) FROM app.helper_consents c
     WHERE c.org_id=s.org_id AND c.user_id=p_user AND c.choice='ai'))
   -- The app version that asked each person: its own consent version, without a notice.
   ELSE app.helper_consented_at(s.org_id,p_user,p_version) END + interval '2 seconds'
 FROM app.helper_group_setups s WHERE s.id=p_setup
$$;

REVOKE EXECUTE ON FUNCTION app.helper_consent_set(uuid,text,text) FROM authenticated;
COMMIT;
