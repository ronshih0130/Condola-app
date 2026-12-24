-- OWN-38-AC3 undo: the owner's page lists bills with one due date by the time they were made again. Run as migration owner.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $undo$
DECLARE fn regprocedure := 'app.b062_pending_reports(uuid,uuid,text,uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'e9957891b6c5b46f9c7b256a4135c590' THEN RAISE EXCEPTION 'owner pending reports drift'; END IF;
  amended := replace(body, 'ORDER BY i.due_date,i.period_start,i.created_at,i.id', 'ORDER BY i.due_date,i.created_at,i.id');
  IF md5(amended) <> '2560a69d68ddaa259b8809493d4adb5a' THEN RAISE EXCEPTION 'owner pending reports patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

COMMIT;
