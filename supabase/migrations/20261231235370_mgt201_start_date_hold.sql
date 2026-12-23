-- MGT-201-AC8 (CoS, 2026-12-22; amends "decides this once" in MGT-185a-AC1): correcting the start date of an active imported
-- lease decides again whether its deposit goes on the first bill, by the same rule as at entry. Only while the lease has no bill
-- of any kind and no recorded deposit. A renewal, or a lease held because of earlier evidence, stays held.
-- app.mgt185a_stamp is otherwise unchanged; ownership and grants stay with CREATE OR REPLACE, and the trigger already fires on start_date.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $pre$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.mgt185a_stamp()'::regprocedure)
    IS DISTINCT FROM '7d696f288fe806d8f8a7991b8f497402' THEN RAISE EXCEPTION 'MGT-201 preflight: mgt185a_stamp changed'; END IF;
END $pre$;

-- A lease held although it started on or after its entry day was held by evidence.
CREATE FUNCTION app.mgt201_deposit_decides(p_org uuid, p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT l.status='active' AND l.esign_status='imported'
      AND (l.deposit_hold IS NULL OR l.start_date < (l.created_at AT TIME ZONE o.timezone)::date)
      AND NOT EXISTS (SELECT FROM public.invoices i WHERE i.org_id=l.org_id AND i.lease_id=l.id)
      AND NOT EXISTS (SELECT FROM app.deposit_receipts r WHERE r.org_id=l.org_id AND r.lease_id=l.id)
      AND NOT app.mgt185a_renewal(l)
    FROM public.leases l JOIN public.organizations o ON o.id=l.org_id WHERE l.org_id=p_org AND l.id=p_lease), false)
$$;
REVOKE ALL ON FUNCTION app.mgt201_deposit_decides(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- For the form and the save: the same answer as the trigger's, whether a move-out settlement was sent (MGT-201-AC7), whether a paper
-- contract is on file, whether complete bills and in-app notices are on, whether a tenant or the current owner has joined, and whether
-- the same tenant has another lease in this unit (as app.mgt185a_renewal matches them): then only the trigger knows a new date's answer.
CREATE FUNCTION app.mgt201_lease_facts(p_org uuid, p_lease uuid)
RETURNS TABLE(deposit_decides boolean, settlement_sent boolean, paper boolean, full_bill boolean, notices boolean, tenant_joined boolean, owner_joined boolean,
  other_lease boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT app.mgt201_deposit_decides(p_org,p_lease),
    EXISTS(SELECT FROM app.deposit_settlement_versions d WHERE d.org_id=p_org AND d.lease_id=p_lease),
    EXISTS(SELECT FROM app.lease_paper_contracts c WHERE c.org_id=p_org AND c.lease_id=p_lease AND c.voided_at IS NULL),
    app.j32_flag_on(p_org,'full_bill_v1'), app.j32_flag_on(p_org,'notification_center_v2'),
    EXISTS(SELECT FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
      WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND lp.role IN ('primary','co_tenant') AND c.user_id IS NOT NULL AND c.is_tenant AND c.archived_at IS NULL),
    EXISTS(SELECT FROM public.leases l JOIN public.organizations o ON o.id=l.org_id
      JOIN public.property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id
      JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
      WHERE l.org_id=p_org AND l.id=p_lease AND c.user_id IS NOT NULL AND c.is_owner AND c.archived_at IS NULL
        AND po.effective_from<=(statement_timestamp() AT TIME ZONE o.timezone)::date
        AND (po.effective_to IS NULL OR po.effective_to>(statement_timestamp() AT TIME ZONE o.timezone)::date)),
    EXISTS(SELECT FROM public.leases l JOIN public.leases p ON p.org_id=l.org_id AND p.unit_id=l.unit_id AND p.id<>l.id AND p.status<>'cancelled'
      JOIN public.lease_parties a ON a.org_id=p.org_id AND a.lease_id=p.id JOIN public.contacts ca ON ca.org_id=a.org_id AND ca.id=a.contact_id
      JOIN public.lease_parties b ON b.org_id=l.org_id AND b.lease_id=l.id JOIN public.contacts cb ON cb.org_id=b.org_id AND cb.id=b.contact_id
      WHERE l.org_id=p_org AND l.id=p_lease AND (ca.id=cb.id OR nullif(ca.phone_e164,'')=cb.phone_e164
        OR nullif(lower(btrim(ca.display_name)),'')=lower(btrim(cb.display_name))))
$$;
REVOKE ALL ON FUNCTION app.mgt201_lease_facts(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt201_lease_facts(uuid,uuid) TO service_role;

CREATE OR REPLACE FUNCTION app.mgt185a_stamp() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE held boolean;
BEGIN
  IF TG_OP='INSERT' THEN
    SELECT NEW.start_date < (transaction_timestamp() AT TIME ZONE o.timezone)::date
      OR NEW.previous_lease_id IS NOT NULL INTO STRICT held FROM public.organizations o WHERE o.id=NEW.org_id;
  ELSE
    NEW.deposit_hold := OLD.deposit_hold;
    held := OLD.deposit_hold IS NOT NULL;
    -- MGT-201-AC8. Without a hold, mgt185a_due below judges the new date against earlier leases, as at entry.
    IF NEW.start_date IS DISTINCT FROM OLD.start_date AND app.mgt201_deposit_decides(OLD.org_id,OLD.id) THEN
      NEW.deposit_hold := NULL;
      SELECT NEW.start_date < (OLD.created_at AT TIME ZONE o.timezone)::date INTO STRICT held FROM public.organizations o WHERE o.id=NEW.org_id;
    END IF;
    -- Both monthly writers take the physical lease lock before writing.
    -- Never acquire their request or monthly key in reverse order.
    held := held OR app.mgt185a_due(NEW) OR app.mgt185a_unanswered(NEW,false);
  END IF;
  -- Discard all caller input, including a forged 'billed' state.
  NEW.deposit_hold := CASE WHEN held THEN app.mgt185a_coverage(NEW) END;
  RETURN NEW;
END $$;
COMMIT;
