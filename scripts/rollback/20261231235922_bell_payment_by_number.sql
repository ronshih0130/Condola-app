-- Undo of 20261231235922_bell_payment_by_number: the bell's question about an occupant's payment has its earlier text again. The answers are the same.
-- Run as migration owner. The app may stay. No row is touched.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $patch$
DECLARE fn constant regprocedure:='app.occupant_payment_result(uuid,uuid,uuid,uuid)'::regprocedure; body text; becomes constant text:=$new$
 SELECT EXISTS(SELECT 1 FROM app.b017_occurrences n
   JOIN public.payments p ON p.org_id=n.org_id AND p.id=n.payment_id AND p.lease_id=n.lease_id
   JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
  WHERE n.org_id=p_org AND n.id=p_occurrence AND n.kind IN ('payment_confirmed','payment_rejected','payment_reversed')
   AND n.payer_contact_id=p_contact AND n.payer_principal_user_id=p_user
   AND p.source='tenant_portal' AND p.payer_contact_id=p_contact AND p.submitted_by=p_user
   AND l.status IN ('pending_signature','active','ended'))
$new$;
BEGIN
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'ec6c5e2384990c2467069a225fecbacb' THEN RAISE EXCEPTION 'bell payment by number undo: app.occupant_payment_result differs from the reviewed text' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_get_functiondef(fn),body,becomes);
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'82774605b8b2025c2db7d06566a68365' THEN RAISE EXCEPTION 'bell payment by number undo: app.occupant_payment_result was not changed as reviewed' USING ERRCODE='23514'; END IF;
END $patch$;
COMMIT;
