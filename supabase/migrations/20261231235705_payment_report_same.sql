-- MGT-226 (CoS 2026-12-23): a tenant's report of money that staff had already recorded is closed without paying a bill.
-- It is stored as 'rejected' with at least one row here, which says which recorded payment it equals. Without a row it is an
-- ordinary rejection. Staff and tenants read the two apart.
-- Additive: one private table, one function for the server role (the table's only writer), and one yes or no for staff. No existing function, row, policy,
-- grant or flag changes. The app version before this one keeps working; it shows such a report as an ordinary rejection with
-- the sentence stored as its reason. To list them: SELECT DISTINCT org_id,report_id FROM app.payment_report_same;
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE app.payment_report_same (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL, lease_id uuid NOT NULL, report_id uuid NOT NULL,
 -- Empty only after that payment itself was removed. The row stays, or the report would read as an ordinary rejection.
 payment_id uuid,
 decided_by uuid NOT NULL, decided_role text NOT NULL CHECK (decided_role IN ('admin','manager','accountant','owner')),
 decided_at timestamptz NOT NULL DEFAULT now(),
 CHECK (report_id<>payment_id),
 UNIQUE (org_id,report_id,payment_id),
 -- Both on one lease of one company. A removed report takes its rows with it.
 FOREIGN KEY (org_id,lease_id,report_id) REFERENCES public.payments(org_id,lease_id,id) ON DELETE CASCADE,
 FOREIGN KEY (org_id,lease_id,payment_id) REFERENCES public.payments(org_id,lease_id,id) ON DELETE SET NULL (payment_id)
);
CREATE INDEX payment_report_same_payment ON app.payment_report_same(org_id,lease_id,payment_id);
ALTER TABLE app.payment_report_same ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.payment_report_same FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON app.payment_report_same TO service_role;
COMMENT ON TABLE app.payment_report_same IS
 'MGT-226: which recorded payments a closed tenant report equals. Server role only: some people on the lease may not know of them.';

CREATE FUNCTION app.payment_report_same_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.payment_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.payments r WHERE r.org_id=NEW.org_id AND r.lease_id=NEW.lease_id
   AND r.id=NEW.report_id AND r.source='tenant_portal' AND r.status='rejected' AND r.rejected_row_invoice_id IS NULL) THEN
  RAISE EXCEPTION 'payment_report_same_not_closed' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER payment_report_same_guard BEFORE INSERT ON app.payment_report_same
 FOR EACH ROW EXECUTE FUNCTION app.payment_report_same_guard();

-- Closes a waiting report and keeps the payments it equals, together or not at all. False: the report no longer waits.
CREATE FUNCTION app.close_same_payment_report(p_org uuid,p_report uuid,p_payments uuid[],p_reason text,p_by uuid,p_role text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record; good integer;
BEGIN
 SELECT p.lease_id,p.currency INTO r FROM public.payments p
  WHERE p.org_id=p_org AND p.id=p_report AND p.source='tenant_portal' AND p.status='submitted' FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM 1 FROM public.payments h WHERE h.org_id=p_org AND h.id=ANY(p_payments) ORDER BY h.id FOR SHARE;
 SELECT count(*) INTO good FROM public.payments h
  WHERE h.org_id=p_org AND h.lease_id=r.lease_id AND h.id=ANY(p_payments) AND h.id<>p_report AND h.status='confirmed' AND h.currency=r.currency;
 IF good=0 OR good<>cardinality(p_payments) OR btrim(coalesce(p_reason,''))='' THEN
  RAISE EXCEPTION 'payment_report_same_payments' USING ERRCODE='23514';
 END IF;
 UPDATE public.payments SET status='rejected',rejected_reason=btrim(p_reason) WHERE org_id=p_org AND id=p_report;
 INSERT INTO app.payment_report_same(org_id,lease_id,report_id,payment_id,decided_by,decided_role)
  SELECT p_org,r.lease_id,p_report,h,p_by,p_role FROM unnest(p_payments) AS h;
 RETURN true;
END $$;
-- Staff only: whether a report was closed as the same payment, for the lists that they read as themselves. Nothing else.
CREATE FUNCTION app.staff_report_same(p_org uuid,p_report uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.has_role(p_org,'{admin,manager,accountant}'::public.org_role[])
  AND EXISTS (SELECT 1 FROM app.payment_report_same s WHERE s.org_id=p_org AND s.report_id=p_report);
$$;
REVOKE ALL ON FUNCTION app.payment_report_same_guard(),app.staff_report_same(uuid,uuid),app.close_same_payment_report(uuid,uuid,uuid[],text,uuid,text)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.staff_report_same(uuid,uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION app.close_same_payment_report(uuid,uuid,uuid[],text,uuid,text) TO service_role;
COMMIT;
