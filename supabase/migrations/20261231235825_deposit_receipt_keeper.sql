-- MGT-168-AC12: the settlement page says who refunds the tenant, by the keeper stored with each recorded deposit. Staff who may read a
-- lease's receipts (pay.record, checked by app.b011_admit) now get that keeper with each of them. Tenants and owners have no way to this
-- function, and what they read (app.b011_view) doesn't change.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE fn regprocedure := 'app.b011_receipt_access(uuid,uuid,text,uuid,uuid,text,jsonb)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '4efbdc3a3d3eb7c114dd51cb26230ab3' THEN RAISE EXCEPTION 'deposit receipt access drift'; END IF;
  amended := replace(body, '''method'',r.method,''proofId'',r.proof_file_id,', '''method'',r.method,''depositCustodian'',r.deposit_custodian,''proofId'',r.proof_file_id,');
  IF md5(amended) <> 'fc1fe7ff9e30100532fb2154cac44935' THEN RAISE EXCEPTION 'deposit receipt access patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;
