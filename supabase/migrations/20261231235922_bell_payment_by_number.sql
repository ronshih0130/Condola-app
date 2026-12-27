-- The bell takes the one payment an entry is about by its number (TEN-53-AC7), speed only.
-- An occupant's list asks app.occupant_payment_result once for every entry about a payment. With statistics from the time when the company
-- had few payments, for example right after a large import, the database went through the company's payments for each of these questions:
-- several thousand rows for three entries. Now the entry is looked up first and gives the payment's number, so one payment is read.
-- The answer stays the same for every entry: the same conditions on the entry, the payment and the lease. An entry's id is unique, so the
-- inner question finds one entry or none, and none means no.
-- Signature, owner, grants and settings stay. Nothing changes if the function differs from its reviewed text.
-- Undo: scripts/rollback/20261231235922_bell_payment_by_number.sql
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $patch$
DECLARE fn constant regprocedure:='app.occupant_payment_result(uuid,uuid,uuid,uuid)'::regprocedure; body text; becomes constant text:=$new$
 SELECT EXISTS(SELECT 1 FROM public.payments p JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
  WHERE (p.id,p.lease_id)=(SELECT n.payment_id,n.lease_id FROM app.b017_occurrences n
    WHERE n.org_id=p_org AND n.id=p_occurrence AND n.kind IN ('payment_confirmed','payment_rejected','payment_reversed')
     AND n.payer_contact_id=p_contact AND n.payer_principal_user_id=p_user)
   AND p.org_id=p_org AND p.source='tenant_portal' AND p.payer_contact_id=p_contact AND p.submitted_by=p_user
   AND l.status IN ('pending_signature','active','ended'))
$new$;
BEGIN
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'82774605b8b2025c2db7d06566a68365' THEN RAISE EXCEPTION 'bell payment by number: app.occupant_payment_result differs from the reviewed text' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_get_functiondef(fn),body,becomes);
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'ec6c5e2384990c2467069a225fecbacb' THEN RAISE EXCEPTION 'bell payment by number: app.occupant_payment_result was not changed as reviewed' USING ERRCODE='23514'; END IF;
END $patch$;
COMMIT;
