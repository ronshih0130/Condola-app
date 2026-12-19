-- MGT-181 AC2/AC3: expose durable reminder dates without changing the
-- existing four-argument TABLE return contract (Postgres cannot replace it).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Explicit version argument, no default: old callers keep the original RPC.
-- The original service-only read supplies the outcome predicates and org fence.
-- The first accepted channel defines the send time for the single reminder line.
-- For a channel-less reminder, admission is the actual scheduling decision;
-- the source event retains the scheduled local day even after due-date edits.
CREATE OR REPLACE FUNCTION app.b136_status(p_org uuid,p_invoice uuid,p_contact uuid,p_kind text,p_version integer)
RETURNS TABLE(line_sent boolean,email_sent boolean,line_bound boolean,email_present boolean,pending boolean,
 outcome text,accepted_at timestamptz,scheduled_at timestamptz,scheduled_date date)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT s.line_sent,s.email_sent,s.line_bound,s.email_present,s.pending,
  CASE WHEN s.line_sent OR s.email_sent THEN 'sent'
       WHEN NOT s.line_bound AND NOT s.email_present THEN 'no_channel'
       WHEN s.pending THEN 'pending'
       ELSE 'not_sent' END,
  least(CASE WHEN s.line_sent THEN r.completed_at END,
        CASE WHEN s.email_sent THEN d.updated_at END),
  a.admitted_at,e.local_date
 FROM app.b136_status(p_org,p_invoice,p_contact,p_kind) s
 JOIN app.b136_rent_admissions a ON a.org_id=p_org AND a.invoice_id=p_invoice
  AND a.contact_id=p_contact AND a.kind=p_kind
 JOIN app.b010_source_events e ON e.org_id=a.org_id AND e.id=a.event_id
 LEFT JOIN app.b037_rent_push_claims c ON c.org_id=a.org_id AND c.event_id=a.event_id
  AND c.recipient_contact_id=a.contact_id AND c.kind=a.kind
 LEFT JOIN app.b033_push_reservations r ON r.org_id=c.org_id AND r.claim_id=c.claim_id
  AND r.notification_id=c.notification_id
 LEFT JOIN app.b028_delivery_attempts d ON d.org_id=a.org_id AND d.source_kind='b136_rent'
  AND d.source_id=a.id AND d.recipient_key='tenant:'||a.contact_id::text AND d.channel='email'
 WHERE p_version=2 AND current_setting('app.active_org_id',true)=p_org::text;
$$;
REVOKE ALL ON FUNCTION app.b136_status(uuid,uuid,uuid,text,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b136_status(uuid,uuid,uuid,text,integer) TO service_role;

-- Preserve the legacy function's owner even if this migration is applied by
-- a different privileged migration role.
DO $owner$
DECLARE v_owner name;
BEGIN
 SELECT pg_get_userbyid(proowner) INTO v_owner
 FROM pg_catalog.pg_proc WHERE oid='app.b136_status(uuid,uuid,uuid,text)'::regprocedure;
 EXECUTE format('ALTER FUNCTION app.b136_status(uuid,uuid,uuid,text,integer) OWNER TO %I',v_owner);
END $owner$;
COMMIT;
