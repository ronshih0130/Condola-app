-- Whoever reported a payment reads its result in the bell, also when they live there without having signed (TEN-53-AC7; 2A).
-- Until now an entry about a payment was for the payer only if they signed the lease (primary, co_tenant). An occupant can report a
-- payment too and heard nothing.
--
-- app.occupant_payment_result is the one rule for an occupant. The app asks it before it writes the entry, the table's own check asks
-- it again, and the list asks it each time it is read. Everybody else keeps the rule they have. It asks for:
-- * a result (confirmed, not confirmed, or taken back later) of a payment this person reported with this account (the page's own rule
--   for "your reports"), so never a payment that staff entered and never one that somebody else reported;
-- * a lease whose payment page opens for them: running, or ended (then their own reports show on the ended lease's page).
-- That the lease still names them is checked beside it, as for everybody else: somebody who was removed gets and reads nothing.
-- app.line_now_receiver (LINE messages about the first two results) goes by the same payer and the same three parts in a lease.
--
-- Changed functions: app.b028_center_recipient_valid, app.b028_center_session. One condition in each; one exact match per function,
-- or nothing is applied. Signature, owner, grants and settings stay. The older Worker asks only for people who signed, as before.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE FUNCTION app.occupant_payment_result(p_org uuid,p_occurrence uuid,p_contact uuid,p_user uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b017_occurrences n
   JOIN public.payments p ON p.org_id=n.org_id AND p.id=n.payment_id AND p.lease_id=n.lease_id
   JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
  WHERE n.org_id=p_org AND n.id=p_occurrence AND n.kind IN ('payment_confirmed','payment_rejected','payment_reversed')
   AND n.payer_contact_id=p_contact AND n.payer_principal_user_id=p_user
   AND p.source='tenant_portal' AND p.payer_contact_id=p_contact AND p.submitted_by=p_user
   AND l.status IN ('pending_signature','active','ended'))
$$;
-- Private: the bell's functions and the server's own bell step ask as the owner.
REVOKE ALL ON FUNCTION app.occupant_payment_result(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE p record; body text;
BEGIN
 FOR p IN SELECT * FROM (VALUES
   ('app.b028_center_recipient_valid()',
    $o$AND lp.lease_id=v_lease AND lp.role IN ('primary','co_tenant') FOR SHARE OF c,lp NOWAIT;$o$,
    $n$AND lp.lease_id=v_lease AND (lp.role IN ('primary','co_tenant')
     OR (lp.role='occupant' AND app.occupant_payment_result(NEW.org_id,e.neutral_source_id,NEW.contact_id,NEW.principal_user_id))) FOR SHARE OF c,lp NOWAIT;$n$),
   ('app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)',
    $o$AND lp.lease_id=v_lease AND lp.role IN ('primary','co_tenant') FOR SHARE OF c,lp NOWAIT;$o$,
    $n$AND lp.lease_id=v_lease AND (lp.role IN ('primary','co_tenant')
      OR (lp.role='occupant' AND app.occupant_payment_result(p_org,r.neutral_source_id,r.contact_id,v_actor))) FOR SHARE OF c,lp NOWAIT;$n$)
  ) AS x(sig,was,becomes) LOOP
  body:=pg_get_functiondef(p.sig::regprocedure);
  IF length(body)-length(replace(body,p.was,''))<>length(p.was) THEN
   RAISE EXCEPTION 'payer result bell: % changed',p.sig USING ERRCODE='23514'; END IF;
  EXECUTE replace(body,p.was,p.becomes);
 END LOOP;
END $patch$;
COMMIT;
