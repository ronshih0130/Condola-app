-- MGT-146-AC2, MGT-205-AC8: before staff open 「記下電話約好的時間」, the repair page can read why the time couldn't be saved. The save
-- (app.b095_staff_record_phone) already refuses a vendor who hasn't accepted the job, but until now nothing told the page, so the
-- form opened, was filled in and was then refused.
--
-- One new function for the app's service role. It answers one of the words of app.b088_agreement_refusal ('no_version',
-- 'work_not_allowed', 'link', 'unshared', 'undecided', 'declined') or null, and never which vendor or anything about the link. It
-- writes nothing. The admission is the one of app.b088_staff_answer_read (session, company, the right to change repairs) with the
-- switches of the save. No existing function, table, right, switch or row changes.
-- Needs 20261231235685 (visit after leaving).
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $check$
BEGIN
 IF to_regprocedure('app.b088_agreement_refusal(uuid,uuid,boolean)') IS NULL THEN
  RAISE EXCEPTION 'agreement refusal read: 20261231235685 is missing' USING ERRCODE='23514'; END IF;
END $check$;

CREATE FUNCTION app.b088_staff_agreement_refusal(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; repair text;
BEGIN
 IF NOT app.b095_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 IF p_ticket IS NULL OR auth.uid() IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 SELECT x.status::text INTO repair FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF repair IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- An ended repair takes no time at all, whatever the vendor's side looks like.
 IF repair NOT IN ('open','triaged','assigned','in_progress','on_hold') THEN RETURN NULL; END IF;
 -- As in app.b095_blocker, which the save asks: a missing estimate stops a first time, not the change of one that was offered or agreed.
 RETURN app.b088_agreement_refusal(p_org,p_ticket,NOT EXISTS(SELECT 1 FROM app.b088_time_state(p_org,p_ticket) s WHERE s.appointment_id IS NOT NULL));
END $$;
REVOKE ALL ON FUNCTION app.b088_staff_agreement_refusal(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b088_staff_agreement_refusal(uuid,uuid,text,uuid,boolean,uuid) TO service_role;
COMMIT;
