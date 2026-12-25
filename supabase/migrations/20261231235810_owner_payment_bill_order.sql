-- OWN-38-AC3: two late bills issued on one day share a due date (MGT-203-AC1). The owner's page listed them by the time they were
-- made, the confirmation pays the older rent month first. With the newer month issued first the two disagreed: the page named the
-- wrong month and the confirmation was refused. The page now reads the bills in the confirmation's order (ALLOCATION_BILLS_SQL).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE fn regprocedure := 'app.b062_pending_reports(uuid,uuid,text,uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '2560a69d68ddaa259b8809493d4adb5a' THEN RAISE EXCEPTION 'owner pending reports drift'; END IF;
  amended := replace(body, 'ORDER BY i.due_date,i.created_at,i.id', 'ORDER BY i.due_date,i.period_start,i.created_at,i.id');
  IF md5(amended) <> 'e9957891b6c5b46f9c7b256a4135c590' THEN RAISE EXCEPTION 'owner pending reports patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;
