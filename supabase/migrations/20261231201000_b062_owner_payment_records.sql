-- OWN-38-AC7: current collecting owner, immutable confirmation attribution.
BEGIN;
CREATE FUNCTION app.b062_payment_records(p_org uuid,p_live uuid,p_env text,p_session uuid)
RETURNS TABLE(id uuid,property text,amount_minor text,currency text,months text[],actor_role text,actor_name text,confirmed_at text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF p_live IS NULL OR app.b062_owner_admitted(p_org,p_env,p_session,p_live) IS NOT TRUE THEN
   RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
 END IF;
 RETURN QUERY
 SELECT p.id,pr.name::text,p.amount_minor::text,btrim(p.currency::text),
   ARRAY(SELECT to_char(i.period_start,'YYYY-MM') FROM public.payment_allocations pa
     JOIN public.invoices i ON i.org_id=pa.org_id AND i.id=pa.invoice_id
     WHERE pa.org_id=p.org_id AND pa.payment_id=p.id ORDER BY i.due_date,i.created_at,i.id),
   a.actor_role,profile.display_name::text,to_char(p.confirmed_at AT TIME ZONE o.timezone,'YYYY-MM-DD HH24:MI')
 FROM public.payments p
 JOIN public.organizations o ON o.id=p.org_id
 JOIN public.properties pr ON pr.org_id=p.org_id AND pr.id=p.property_id
 JOIN app.b010_payment_confirmations a ON a.org_id=p.org_id AND a.payment_id=p.id
 CROSS JOIN LATERAL app.m176_lease_collector(p.org_id,p.lease_id) lc
 JOIN public.contacts c ON c.org_id=p.org_id AND c.id=lc.owner_contact_id
 LEFT JOIN public.profiles profile ON profile.id=a.actor_user_id
 WHERE p.org_id=p_org AND p.status='confirmed' AND p.source='tenant_portal'
   AND lc.collector='owner' AND c.user_id=auth.uid() AND c.is_owner AND c.archived_at IS NULL
   AND pr.archived_at IS NULL
   AND (a.direct_owner_contact_id=c.id OR a.on_behalf_of_owner_contact_id=c.id)
   AND EXISTS (SELECT 1 FROM public.property_owners po WHERE po.org_id=p_org
     AND po.property_id=p.property_id AND po.owner_contact_id=c.id
     AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date
     AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date))
 ORDER BY p.confirmed_at DESC,p.id;
END $$;
REVOKE ALL ON FUNCTION app.b062_payment_records(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b062_payment_records(uuid,uuid,text,uuid) TO authenticated;
COMMIT;
