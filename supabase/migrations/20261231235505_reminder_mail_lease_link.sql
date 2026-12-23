-- TEN-64-AC7 (CoS, 2026-12-22): the rent reminder Email's link names the lease of its bill, as the notification center's does.
-- One more key, `leaseId`, in what the mail is written from. Who gets the mail, when, its text, ownership and grants are
-- unchanged.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE fn regprocedure := 'app.b136_email_start(uuid,uuid,text)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '3c0c1ae845ad767c23e0a63ec08f84ca' THEN RAISE EXCEPTION 'reminder mail lease link preflight: b136_email_start changed'; END IF;
  amended := replace(body, $sql$'roomLabel',r.label)$sql$, $sql$'roomLabel',r.label,'leaseId',l.id::text)$sql$);
  IF md5(amended) <> 'f2f7e4881f73335d52cb75c3bba7f8ba' THEN RAISE EXCEPTION 'reminder mail lease link: b136_email_start patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;
