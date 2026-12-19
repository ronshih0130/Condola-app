-- PLT-55-AC11 / MGT-181: extend the 186000 dated evidence body.
-- CREATE OR REPLACE preserves its owner and ACL; retain the exact security config.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Explicit version argument, no default: old callers keep the original RPC.
-- Preserve the original outcome predicates and org fence in one joined read.
-- The first accepted channel defines the send time for the single reminder line.
-- For a channel-less reminder, admission is the actual scheduling decision;
-- the source event retains the scheduled local day even after due-date edits.
CREATE OR REPLACE FUNCTION app.b136_status(p_org uuid,p_invoice uuid,p_contact uuid,p_kind text,p_version integer)
RETURNS TABLE(line_sent boolean,email_sent boolean,line_bound boolean,email_present boolean,pending boolean,
 outcome text,accepted_at timestamptz,scheduled_at timestamptz,scheduled_date date)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 WITH evidence AS (
 SELECT bool_or(coalesce(r.status='settled',false)) AS line_sent,
  bool_or(coalesce(d.status='accepted',false)) AS email_sent,
  a.line_bound,a.email_planned AS email_present,
  bool_or((app.b136_admission_current(p_org,a.id,clock_timestamp()) IS TRUE AND (
   (a.line_planned AND app.b033_push_enabled(p_org) IS TRUE AND app.b120_flag(p_org,'line_rent_push') IS TRUE
    AND app.b033_portal_enabled(p_org,'tenant') IS TRUE
    AND (c.claim_id IS NULL OR (c.state='claimed' AND (r.claim_id IS NULL OR r.status IN ('reserved','dispatching','unknown','released'))
     AND NOT EXISTS(SELECT 1 FROM app.b033_push_fallbacks f WHERE f.org_id=a.org_id AND f.claim_id=c.claim_id))))
   OR (a.email_planned AND d.status IN ('queued','claimed') AND app.b136_email_claim_current(p_org,d.id,clock_timestamp()) IS TRUE))) IS TRUE) AS pending,
  -- Across offsets, any accepted channel wins; the earliest accepted
  -- timestamp wins, with equal timestamps producing the same evidence.
  least(min(r.completed_at) FILTER (WHERE r.status='settled'),
        min(d.updated_at) FILTER (WHERE d.status='accepted')) AS accepted_at,
  -- A later switch OFF stamps the admission even for earlier failures.
  -- Include terminal outcomes without a preference hold, including other LINE suppression reasons.
  bool_or((d.status IN ('failed','unknown') AND d.suppression_reason IS NULL) IS TRUE
    OR ((c.state IN ('suppressed','fallback') OR r.status IN ('unknown','expired') OR r.has_unknown
         OR EXISTS(SELECT 1 FROM app.b033_push_fallbacks f WHERE f.org_id=c.org_id AND f.claim_id=c.claim_id))
        AND c.suppression_reason IS NULL) IS TRUE) AS not_preference_held,
  a.admitted_at,e.local_date,a.suppression_reason
 FROM app.b136_rent_admissions a
 JOIN app.b010_source_events e ON e.org_id=a.org_id AND e.id=a.event_id
 LEFT JOIN app.b037_rent_push_claims c ON c.org_id=a.org_id AND c.event_id=a.event_id
  AND c.recipient_contact_id=a.contact_id AND c.kind=a.kind
 LEFT JOIN app.b033_push_reservations r ON r.org_id=c.org_id AND r.claim_id=c.claim_id
  AND r.notification_id=c.notification_id
 LEFT JOIN app.b028_delivery_attempts d ON d.org_id=a.org_id AND d.source_kind='b136_rent'
  AND d.source_id=a.id AND d.recipient_key='tenant:'||a.contact_id::text AND d.channel='email'
 WHERE p_version=2 AND current_setting('app.active_org_id',true)=p_org::text
  AND a.org_id=p_org AND a.invoice_id=p_invoice AND a.contact_id=p_contact AND a.kind=p_kind
 GROUP BY a.id,a.line_bound,a.email_planned,a.admitted_at,e.local_date,a.suppression_reason
 )
 SELECT line_sent,email_sent,line_bound,email_present,pending,
  CASE WHEN line_sent OR email_sent THEN 'sent'
       WHEN NOT line_bound AND NOT email_present THEN 'no_channel'
       WHEN suppression_reason='suppressed_by_preference' AND NOT not_preference_held THEN 'suppressed_preference'
       WHEN pending THEN 'pending'
       ELSE 'not_sent' END,
  accepted_at,admitted_at,local_date
 FROM evidence;
$$;
COMMIT;
