-- PLT-78-AC4: what the sheet behind 「修改或加照片」 and 「建立報修」 shows. The link names the group and, for a card, the one repair.
-- Additive: two read functions. Nothing is stored or changed.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- NULL = no form: the group is not linked any more, or the caller is not a tenant of its lease. Exactly the group named, never the newest one
-- (app.helper_my_setup) and never another lease, so somebody with two leases gets the right form from each group.
-- state: open = the person's own open repair, with its content. sent, lost = it was sent, or it ended another way.
--        new = an empty form: 「建立報修」, or the card belongs to a roommate, of which nothing is said here.
CREATE FUNCTION app.helper_sheet_read(p_org uuid,p_setup uuid,p_draft uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('leaseId',s.lease_id,'state',CASE
    WHEN p_draft IS NULL OR d.user_id<>i.user_id THEN 'new'
    WHEN d.state='confirmed' THEN 'sent'
    WHEN d.id IS NULL OR d.closed_at IS NOT NULL OR d.expires_at<=clock_timestamp() THEN 'lost'
    ELSE 'open' END)
   ||CASE WHEN d.user_id=i.user_id AND d.closed_at IS NULL AND d.expires_at>clock_timestamp()
    THEN jsonb_build_object('draftId',d.id,'item',d.item,'symptom',d.symptom,'started',d.started,'slots',to_jsonb(d.slots)) ELSE '{}'::jsonb END
 FROM app.helper_group_setups s JOIN app.b033_line_identities i ON i.line_channel_id=s.line_channel_id AND i.user_id=auth.uid()
  LEFT JOIN app.helper_drafts d ON d.id=p_draft AND d.setup_id=s.id
 WHERE s.id=p_setup AND s.org_id=p_org AND current_setting('app.active_org_id',true)=p_org::text
  AND s.used_at IS NOT NULL AND s.ended_at IS NULL AND s.expires_at>clock_timestamp()
  AND app.helper_group_lease_ok(s.org_id,s.lease_id,s.line_channel_id)
  AND app.helper_group_tenant(s.org_id,s.lease_id,s.line_channel_id,i.id) IS NOT NULL
 LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.helper_sheet_read(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.helper_sheet_read(uuid,uuid,uuid) TO authenticated;

-- The repair this person's request already made for the group's lease; NULL = none yet. After a lost answer the same request gets the same
-- repair back, so nobody is told to report it again.
CREATE FUNCTION app.helper_sheet_ticket(p_org uuid,p_setup uuid,p_request uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT e.ticket_id FROM app.b088_visit_events e JOIN app.helper_group_setups s ON s.id=p_setup AND s.org_id=p_org AND s.lease_id=e.lease_id
 WHERE e.org_id=p_org AND e.actor_user_id=auth.uid() AND e.request_id=p_request AND e.reason='reported'
  AND current_setting('app.active_org_id',true)=p_org::text
$$;
REVOKE ALL ON FUNCTION app.helper_sheet_ticket(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.helper_sheet_ticket(uuid,uuid,uuid) TO authenticated;
COMMIT;
