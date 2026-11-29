-- B-071 S2 / MGT-130 (hub #232 "Withdrawn notice card"): the STAFF renewal read also returns the current
-- move-out notice version (including a withdrawn notice's planned date, giver and channel), as drawn on R31-STAFF.
-- Read-only: same signature, admission, grants and body as 20261128110000_b071_renewal_s1.sql, plus one key.
-- The tenant read app.b089_read is NOT changed (S1 review L1: never a notice the tenant side did not give).
-- No flag, table, grant widening or write. Apply only after 20261128110000.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
CREATE OR REPLACE FUNCTION app.b071_read_renewal(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_inputs jsonb,p_cursor integer,p_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE snapshot jsonb; histories jsonb; saved_terms jsonb; zone text;
BEGIN
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,false) THEN RETURN '{"status":"disabled"}'; END IF;
 SELECT to_jsonb(termrow) INTO saved_terms FROM app.lease_renewal_term_revisions termrow WHERE org_id=p_org AND lease_id=p_lease ORDER BY revision DESC LIMIT 1;
 p_inputs:=coalesce(p_inputs,saved_terms->'inputs');
 snapshot:=app.b071_snapshot(p_org,p_lease,p_inputs);
 IF snapshot IS NULL THEN RETURN '{"status":"not_found"}'; END IF;
 SELECT p.timezone INTO zone FROM public.properties p JOIN public.leases l ON l.org_id=p.org_id AND l.property_id=p.id WHERE l.org_id=p_org AND l.id=p_lease;
 SELECT coalesce(jsonb_agg(to_jsonb(vrow) ORDER BY vrow.party_key,vrow.revision DESC),'[]'::jsonb) INTO histories FROM
 (SELECT * FROM app.lease_party_intent_versions WHERE org_id=p_org AND lease_id=p_lease AND (p_cursor IS NULL OR revision<p_cursor) ORDER BY revision DESC,party_key LIMIT 50) vrow;
 RETURN snapshot||jsonb_build_object('status','ready','history',histories,'savedTerms',saved_terms,
 'currentTerms',(SELECT jsonb_build_object('startDate',start_date,'endDate',end_date,'rentMinor',rent_amount_minor::text,'frequency',rent_frequency,'dueDay',due_day,'depositMinor',deposit_amount_minor::text,'currency',currency,
 'minorUnit',(SELECT minor_unit FROM public.currencies WHERE code=currency)) FROM public.leases WHERE org_id=p_org AND id=p_lease),
 'notice',(SELECT to_jsonb(effective) FROM app.read_effective_move_out_notice(p_org,p_lease,(clock_timestamp() AT TIME ZONE zone)::date) effective),
 -- Staff-only: the one notice head's current version, active or withdrawn. Unknown (legacy) giver stays NULL.
 'noticeVersion',(SELECT jsonb_build_object('status',v.status,'plannedOn',v.planned_move_out_on,'noticeOn',v.notice_on,'source',v.source,
  'channel',v.staff_channel,'giverSide',v.giver_side,'giverPartyKey',v.giver_party_key,'revision',v.revision,
  'corrected',(v.status='active' AND v.giver_party_key IS NOT NULL AND EXISTS(SELECT 1 FROM app.lease_move_out_notice_versions prev
   WHERE prev.org_id=v.org_id AND prev.lease_id=v.lease_id AND prev.revision=v.predecessor AND prev.status='active' AND prev.giver_party_key=v.giver_party_key)))
  FROM app.lease_move_out_notices h JOIN app.lease_move_out_notice_versions v ON v.org_id=h.org_id AND v.lease_id=h.lease_id AND v.revision=h.current_revision
  WHERE h.org_id=p_org AND h.lease_id=p_lease));
END $$;
REVOKE ALL ON FUNCTION app.b071_read_renewal(uuid,uuid,text,uuid,uuid,jsonb,integer,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b071_read_renewal(uuid,uuid,text,uuid,uuid,jsonb,integer,boolean) TO service_role;
COMMIT;
