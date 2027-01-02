-- B-010. The two invoker functions from 20261030120000 already check the original
-- transaction and active membership. org_read lets that member read its organization.
-- Use the same transaction instant as the bill. No change to existing entries or rights.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE
  fn regprocedure;
  before_md5 text;
  after_md5 text;
  body text;
  amended text;
BEGIN
  FOR fn, before_md5, after_md5 IN VALUES
    ('public.post_reversal(uuid,text)'::regprocedure, 'd37d978b85c7f701f304738e7c29d5e7', '1f26b7b36f5048a040cd729d1391381c'),
    ('public.post_reversal(uuid,text,uuid)'::regprocedure, '881e395d1e7adf84ed0a2c2c68d9cf4c', 'b6a89658e5bf290149380dd05ccea70a')
  LOOP
    SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn AND NOT prosecdef;
    IF md5(body) IS DISTINCT FROM before_md5 THEN
      RAISE EXCEPTION 'one company day patch: % differs from the reviewed text', fn;
    END IF;
    amended := replace(body,
      $old$(timezone('Asia/Taipei', now()))::date$old$,
      $new$(SELECT (now() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id = t.org_id)$new$);
    IF amended = body OR md5(amended) IS DISTINCT FROM after_md5 THEN
      RAISE EXCEPTION 'one company day patch: % was not changed as reviewed', fn;
    END IF;
    EXECUTE replace(pg_get_functiondef(fn), body, amended);

    IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid = fn AND NOT prosecdef) IS DISTINCT FROM after_md5
       OR has_function_privilege('anon', fn, 'EXECUTE')
       OR NOT has_function_privilege('authenticated', fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'one company day patch: % failed the closing check', fn;
    END IF;
  END LOOP;
END $patch$;

COMMIT;
