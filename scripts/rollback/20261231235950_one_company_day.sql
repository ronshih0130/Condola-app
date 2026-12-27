-- Undo one company day as migration owner after reverting the Worker.
-- Future reversals use Taipei again. Posted entries and receipts stay as recorded.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $undo$
DECLARE
  fn regprocedure;
  before_md5 text;
  after_md5 text;
  body text;
  amended text;
BEGIN
  FOR fn, before_md5, after_md5 IN VALUES
    ('public.post_reversal(uuid,text)'::regprocedure, '1f26b7b36f5048a040cd729d1391381c', 'd37d978b85c7f701f304738e7c29d5e7'),
    ('public.post_reversal(uuid,text,uuid)'::regprocedure, 'b6a89658e5bf290149380dd05ccea70a', '881e395d1e7adf84ed0a2c2c68d9cf4c')
  LOOP
    SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn AND NOT prosecdef;
    IF md5(body) IS DISTINCT FROM before_md5 THEN
      RAISE EXCEPTION 'one company day undo: % differs from the reviewed text', fn;
    END IF;
    amended := replace(body,
      $old$(SELECT (now() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id = t.org_id)$old$,
      $new$(timezone('Asia/Taipei', now()))::date$new$);
    IF amended = body OR md5(amended) IS DISTINCT FROM after_md5 THEN
      RAISE EXCEPTION 'one company day undo: % was not changed as reviewed', fn;
    END IF;
    EXECUTE replace(pg_get_functiondef(fn), body, amended);

    IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid = fn AND NOT prosecdef) IS DISTINCT FROM after_md5
       OR has_function_privilege('anon', fn, 'EXECUTE')
       OR NOT has_function_privilege('authenticated', fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'one company day undo: % failed the closing check', fn;
    END IF;
  END LOOP;
END $undo$;

COMMIT;
