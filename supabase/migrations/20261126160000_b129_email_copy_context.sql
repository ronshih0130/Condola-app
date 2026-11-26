-- PLT-57-AC2/4/5, Round 26 hub #110. Read-only copy context, no new producers or flags.
-- Protected tables remain private. Callers retain existing B028/B120 claims and S3a final suppression.
BEGIN;
CREATE FUNCTION app.b129_handoff_labels(p_org uuid,p_claim uuid,p_env_v2 boolean)
RETURNS TABLE(name text,property text,item text,tenant text,month text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
BEGIN
 IF app.b120_brand(p_org,p_env_v2) IS NOT TRUE THEN RETURN; END IF;
 RETURN QUERY
SELECT CASE WHEN r.persona='staff' THEN pr.display_name ELSE recipient.display_name END AS name,
      property.name AS property,t.title AS item,payer.display_name AS tenant,
      CASE WHEN e.kind IN ('payment_report_edited','payment_report_withdrawn') AND captures.months=1 THEN extract(month FROM captures.bill_month)::text
      WHEN e.kind='payment_confirmed' AND periods.months=1 THEN extract(month FROM periods.period_start)::text END AS month
     FROM app.b120_handoff_deliveries d
     JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
     JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
     LEFT JOIN public.profiles pr ON pr.id=r.principal_id AND r.persona='staff'
     LEFT JOIN public.contacts recipient ON recipient.org_id=r.org_id AND recipient.id=r.contact_id
     LEFT JOIN public.invitations invitation ON invitation.org_id=e.org_id AND invitation.id=e.source_id AND e.source_table='invitations'
     LEFT JOIN public.leases l ON l.org_id=e.org_id AND l.id=coalesce(e.lease_id,invitation.lease_id)
     LEFT JOIN public.units u ON u.org_id=e.org_id AND u.id=e.unit_id
     LEFT JOIN public.maintenance_tickets t ON t.org_id=e.org_id AND t.id=e.ticket_id
     LEFT JOIN public.properties property ON property.org_id=e.org_id AND property.id=coalesce(t.property_id,l.property_id,u.property_id)
     LEFT JOIN public.payments payment ON payment.org_id=e.org_id AND payment.id=e.source_id
       AND e.kind IN ('payment_confirmed','payment_report_edited','payment_report_withdrawn')
     LEFT JOIN public.contacts payer ON payer.org_id=payment.org_id AND payer.id=payment.payer_contact_id
     LEFT JOIN LATERAL (
       SELECT min(i.period_start) AS period_start,count(DISTINCT to_char(i.period_start,'YYYY-MM')) AS months
       FROM public.payment_allocations a JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
       WHERE a.org_id=payment.org_id AND a.payment_id=payment.id AND a.amount_minor>0
     ) periods ON true
     LEFT JOIN LATERAL (
       SELECT min(cr.bill_month) AS bill_month,count(DISTINCT cr.bill_month) AS months
       FROM app.b117_report_capture_rows cr WHERE cr.org_id=payment.org_id AND cr.payment_id=payment.id
         AND cr.kind=CASE e.kind WHEN 'payment_report_withdrawn' THEN 'withdrawn' ELSE 'sent' END
     ) captures ON true
     WHERE d.org_id=p_org AND d.claim_id=p_claim AND d.status IN ('pending','email') AND app.b120_authorized(p_org,r.id,p_env_v2);
END $$;
CREATE FUNCTION app.b129_invitation_labels(p_org uuid,p_source_kind text,p_source_id uuid,p_env_v2 boolean)
RETURNS TABLE(invitation_id uuid,kind text,status text,email text,expires_at timestamptz,signing_version_id uuid,company text,inviter text,role text,property text,suppressed boolean,locale text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
 OR app.b120_brand(p_org,p_env_v2) IS NOT TRUE THEN RETURN; END IF;
 -- Distinguish a known non-invitation event from a missing/deleted invitation.
 IF p_source_kind='b028_event' AND EXISTS(SELECT 1 FROM app.b028_notification_events e
   WHERE e.org_id=p_org AND e.id=p_source_id AND e.kind<>'invite_issued') THEN
  RETURN QUERY SELECT NULL::uuid,'other'::text,NULL::text,NULL::text,NULL::timestamptz,
    NULL::uuid,NULL::text,NULL::text,NULL::text,NULL::text,false,NULL::text;
  RETURN;
 END IF;
 RETURN QUERY
SELECT i.id AS invitation_id,CASE i.kind WHEN 'team_member' THEN 'staff' ELSE i.kind::text END AS kind,
      i.status::text AS status,i.email::text AS email,i.expires_at,i.signing_version_id,o.name AS company,
      inviter.display_name AS inviter,CASE i.role::text WHEN 'admin' THEN '管理員' WHEN 'manager' THEN '經理' WHEN 'accountant' THEN '會計' WHEN 'maintenance' THEN '維修' END AS role,
      CASE WHEN i.kind='tenant' THEN (SELECT p.name FROM public.leases l
        JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id WHERE l.org_id=i.org_id AND l.id=i.lease_id)
      WHEN i.kind='owner' THEN (SELECT string_agg(p.name,'、' ORDER BY p.name,p.id)
        FROM public.property_owners po JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id
        WHERE po.org_id=i.org_id AND po.owner_contact_id=i.contact_id AND p.archived_at IS NULL) END AS property,
      app.b001s3a_generic_invite_suppressed(i.org_id,'invitation',i.id) AS suppressed,recipient.locale::text AS locale
     FROM public.invitations i JOIN public.organizations o ON o.id=i.org_id
     LEFT JOIN public.profiles inviter ON inviter.id=i.invited_by
     LEFT JOIN public.contacts recipient ON recipient.org_id=i.org_id AND recipient.id=i.contact_id
     WHERE i.org_id=p_org
       AND ((p_source_kind='invitation' AND i.id=p_source_id) OR (p_source_kind='b028_event' AND EXISTS(
         SELECT 1 FROM app.b028_notification_events e WHERE e.org_id=i.org_id AND e.id=p_source_id
           AND e.kind='invite_issued' AND e.source_table='invitations' AND e.source_id=i.id)));
END $$;
-- PLT-55-AC6 / PLT-57-AC2: ownership/fallback bookkeeping is not a send queue.
-- No delivery mutation; expose only a scoped boolean, never private attempt rows.
CREATE FUNCTION app.b129_fallback_email_queued(p_org uuid,p_notification uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 SELECT app.b028_delivery_enabled(p_org) IS TRUE AND EXISTS (
  SELECT 1 FROM app.b028_delivery_attempts a
  WHERE a.org_id=p_org AND a.channel='email' AND a.status IN ('queued','claimed','accepted','unknown')
    AND ((a.source_kind='line_notification' AND a.source_id=p_notification)
      OR EXISTS (SELECT 1 FROM app.b120_handoff_deliveries d
        WHERE d.org_id=p_org AND d.notification_id=p_notification AND d.email_attempt_id=a.id))
 );
$$;
REVOKE ALL ON FUNCTION app.b129_fallback_email_queued(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b129_fallback_email_queued(uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION app.b129_handoff_labels(uuid,uuid,boolean),app.b129_invitation_labels(uuid,text,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b129_handoff_labels(uuid,uuid,boolean),app.b129_invitation_labels(uuid,text,uuid,boolean) TO service_role;
COMMIT;
