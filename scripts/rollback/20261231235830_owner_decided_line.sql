-- OWN-38-AC6, AC9 undo: an owner's decision makes no LINE message again. Run as migration owner, with all LINE sending off and no
-- message waiting: one that waits would name the company instead of the owner. The app may stay.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $undo$
DECLARE p record; body text;
BEGIN
 FOR p IN SELECT * FROM (VALUES ('app.b120_source_hook()','4474a7f4e427f0572efa7071ff13ac05'),('app.b120_context(uuid,uuid,boolean)','03d4820dfd0f35ef9eb87e6615104a22')) AS x(sig,hash) LOOP
  IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid=p.sig::regprocedure) IS DISTINCT FROM p.hash THEN
   RAISE EXCEPTION 'owner decided line undo: % changed',p.sig USING ERRCODE='23514'; END IF;
 END LOOP;
 FOR p IN SELECT * FROM (VALUES
  (1,'app.b120_context(uuid,uuid,boolean)',$o$'company',company,'vars',vars,'destination',dest)
  -- OWN-38-AC6, AC9: the owner decided on their own page. Staff who recorded it for the owner are staff.
  ||CASE WHEN e.kind='payment_confirmed' AND EXISTS(SELECT 1 FROM app.b010_payment_confirmations x
     WHERE x.org_id=e.org_id AND x.payment_id=e.source_id AND x.confirmed_via='owner_direct')
   OR e.kind='payment_rejected' AND EXISTS(SELECT 1 FROM app.b062_rejection_actors x
     WHERE x.org_id=e.org_id AND x.payment_id=e.source_id AND x.actor_role='owner')
   THEN '{"decidedByOwner":true}'::jsonb ELSE '{}'::jsonb END;$o$,
     $n$'company',company,'vars',vars,'destination',dest);$n$),
  (2,'app.b120_source_hook()',$o$AND ctx.actor_id=auth.uid() AND ctx.role IN ('admin','manager','accountant','owner'))) THEN$o$,
     $n$AND ctx.actor_id=auth.uid() AND ctx.role IN ('admin','manager','accountant'))) THEN$n$),
  (3,'app.b120_source_hook()',$o$ -- OWN-38-AC6, AC9: the owner's own decision makes the tenant's LINE message like a decision by staff. No Email: for that
 -- the page would have to write app.b028_notification_events too, and it doesn't.
$o$,
     $n$ -- OWN-38-AC6: only a payment-specific, admitted B-010 context can suppress
 -- the automatic handoff. No caller-controlled delivery setting.
 IF TG_TABLE_NAME='payments' THEN
   IF NEW.status='confirmed' AND current_setting('app.b062_quiet_confirm_payment',true)=NEW.id::text THEN
    IF EXISTS (
      SELECT 1 FROM app.b010_payment_contexts ctx
      WHERE ctx.tx_id=txid_current() AND ctx.org_id=NEW.org_id AND ctx.lease_id=NEW.lease_id
        AND ctx.actor_id=auth.uid() AND ctx.role='owner' AND ctx.b062_quiet_confirm_payment=NEW.id
   ) THEN RETURN NULL; END IF;
   END IF;
 END IF;
$n$)
 ) AS x(n,sig,was,becomes) ORDER BY n LOOP
  body:=pg_get_functiondef(p.sig::regprocedure);
  IF length(body)-length(replace(body,p.was,''))<>length(p.was) THEN
   RAISE EXCEPTION 'owner decided line undo: % (%)',p.sig,p.n USING ERRCODE='23514'; END IF;
  EXECUTE replace(body,p.was,p.becomes);
 END LOOP;
 FOR p IN SELECT * FROM (VALUES ('app.b120_source_hook()','06381979c09642235d333cfcdb51b24c'),('app.b120_context(uuid,uuid,boolean)','b7d54b88bb1c1116317430c0fcc94fc1')) AS x(sig,hash) LOOP
  IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid=p.sig::regprocedure) IS DISTINCT FROM p.hash THEN
   RAISE EXCEPTION 'owner decided line undo: the new text of % differs',p.sig USING ERRCODE='23514'; END IF;
 END LOOP;
END $undo$;
COMMIT;
