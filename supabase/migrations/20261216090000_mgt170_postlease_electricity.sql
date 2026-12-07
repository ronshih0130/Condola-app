-- MGT-170 / Round 37: linked electricity deductions, no invoice.
ALTER TABLE app.deposit_settlement_lines ADD COLUMN source_electricity_registration_id uuid;
-- Validate links when written, but keep historical identifiers after withdrawal.
CREATE FUNCTION app.b011_electricity_link_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.source_electricity_registration_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM app.j32_electricity_registrations g WHERE g.id=NEW.source_electricity_registration_id
   AND g.org_id=NEW.org_id AND g.lease_id=NEW.lease_id FOR KEY SHARE
 ) THEN RAISE EXCEPTION 'invalid electricity registration link' USING ERRCODE='23503'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b011_electricity_link_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b011_electricity_link_guard BEFORE INSERT OR UPDATE OF org_id,lease_id,source_electricity_registration_id
 ON app.deposit_settlement_lines FOR EACH ROW EXECUTE FUNCTION app.b011_electricity_link_guard();
CREATE UNIQUE INDEX b011_electricity_per_version ON app.deposit_settlement_lines(settlement_id,version_no,source_electricity_registration_id)
 WHERE removed_at IS NULL AND source_electricity_registration_id IS NOT NULL;

CREATE FUNCTION app.j32_electricity_deducted(p_org uuid,p_registration uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.deposit_settlement_lines x
 JOIN app.deposit_settlement_records h ON h.org_id=x.org_id AND h.id=x.settlement_id
 WHERE x.org_id=p_org AND x.source_electricity_registration_id=p_registration
 AND x.version_no=h.sent_version AND x.removed_at IS NULL AND h.status<>'void')
$$;
REVOKE ALL ON FUNCTION app.j32_electricity_deducted(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Source consistency shared by the complete-bill planner, offer and locked send.
CREATE FUNCTION app.j32_registration_current(g app.j32_electricity_registrations) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (
  SELECT 1 FROM public.utility_allocation_runs ru
  JOIN public.utility_allocation_lines al ON al.org_id=ru.org_id AND al.run_id=ru.id
  JOIN public.meters m ON m.org_id=ru.org_id AND m.id=ru.meter_id
  JOIN public.units u ON u.org_id=m.org_id AND u.id=m.unit_id
  LEFT JOIN public.rooms r ON r.org_id=al.org_id AND r.id=al.room_id
  WHERE ru.org_id=g.org_id AND ru.id=g.run_id AND al.id=g.allocation_line_id
   AND ru.status IN ('approved','posted') AND al.lease_id=g.lease_id AND al.bearer='tenant'
   AND m.utility='electricity' AND coalesce(r.electricity_method,u.electricity_method) IN ('submeter','by_reading','even')
   AND al.amount_minor=g.amount_minor AND ru.period_start=g.period_start AND ru.period_end=g.period_end
   AND btrim(ru.currency)=btrim(g.currency)
   AND al.posted_invoice_id IS NULL AND al.posted_invoice_line_id IS NULL
   AND al.posted_ledger_transaction_id IS NULL AND al.posted_amount_minor IS NULL
 )
$$;
REVOKE ALL ON FUNCTION app.j32_registration_current(app.j32_electricity_registrations) FROM PUBLIC,anon,authenticated,service_role;

-- A physical target's exact registered period cannot be billed twice across successive leases.
-- Lease targets determine overlap: a whole-unit lease covers every room in that unit;
-- two room leases overlap only when they target the same room.
-- Preserve a sent link to its own allocation, but match other leases only for billable lines.
CREATE FUNCTION app.j32_same_electricity_period(g app.j32_electricity_registrations,p_allocation uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT g.allocation_line_id=p_allocation OR EXISTS (
  SELECT 1 FROM public.utility_allocation_lines al
  JOIN public.utility_allocation_runs ru ON ru.org_id=al.org_id AND ru.id=al.run_id
  JOIN public.meters m ON m.org_id=ru.org_id AND m.id=ru.meter_id
  JOIN public.units u ON u.org_id=m.org_id AND u.id=m.unit_id
  LEFT JOIN public.rooms r ON r.org_id=al.org_id AND r.id=al.room_id
  JOIN public.leases next ON next.org_id=al.org_id AND next.id=al.lease_id
  JOIN public.leases old ON old.org_id=next.org_id AND old.id=g.lease_id
  WHERE al.org_id=g.org_id AND al.id=p_allocation AND next.id<>old.id
   AND al.lease_id IS NOT NULL AND al.bearer='tenant' AND al.amount_minor>0
   AND coalesce(r.electricity_method,u.electricity_method) IN ('submeter','by_reading','even')
   AND next.unit_id=old.unit_id AND (next.target_room_id=old.target_room_id OR next.target_unit_id IS NOT NULL OR old.target_unit_id IS NOT NULL)
   AND m.utility='electricity' AND ru.period_start=g.period_start AND ru.period_end=g.period_end
 )
$$;
REVOKE ALL ON FUNCTION app.j32_same_electricity_period(app.j32_electricity_registrations,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.j32_allocation_deducted(p_org uuid,p_allocation uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.j32_electricity_registrations g WHERE g.org_id=p_org
  AND app.j32_same_electricity_period(g,p_allocation) AND app.j32_electricity_deducted(g.org_id,g.id))
$$;
REVOKE ALL ON FUNCTION app.j32_allocation_deducted(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Planner visibility is deliberately broader than the card's offer rule.
CREATE FUNCTION app.j32_registration_unbilled(g app.j32_electricity_registrations) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id=g.org_id AND il.allocation_line_id=g.allocation_line_id)
 AND NOT EXISTS (SELECT 1 FROM app.j32_electricity_withdrawals w WHERE w.org_id=g.org_id AND w.registration_id=g.id)
$$;
REVOKE ALL ON FUNCTION app.j32_registration_unbilled(app.j32_electricity_registrations) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION app.j32_postlease_offerable(g app.j32_electricity_registrations,p_end date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT p_end IS NOT NULL AND g.period_start<=p_end AND g.amount_minor>0
 AND app.j32_registration_current(g) AND app.j32_registration_unbilled(g)
 AND NOT EXISTS (SELECT 1 FROM app.j32_electricity_registrations prior WHERE prior.org_id=g.org_id AND prior.id<>g.id
  AND app.j32_same_electricity_period(prior,g.allocation_line_id) AND app.j32_electricity_deducted(prior.org_id,prior.id))
 AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id=g.org_id
  AND il.allocation_line_id IS NOT NULL AND app.j32_same_electricity_period(g,il.allocation_line_id))
 AND NOT EXISTS (SELECT 1 FROM public.leases old JOIN public.leases next ON next.org_id=old.org_id
  AND next.unit_id=old.unit_id AND (next.target_room_id=old.target_room_id OR next.target_unit_id IS NOT NULL OR old.target_unit_id IS NOT NULL)
  WHERE old.org_id=g.org_id AND old.id=g.lease_id AND next.id<>old.id
   AND next.status::text IN ('active','ended','terminated','pending_signature')
   AND next.start_date>=old.start_date AND next.start_date BETWEEN g.period_start AND g.period_end)
$$;
REVOKE ALL ON FUNCTION app.j32_postlease_offerable(app.j32_electricity_registrations,date) FROM PUBLIC,anon,authenticated,service_role;

-- Utility registration details already require stmt.view. Return only status for the visible run's own allocation IDs.
CREATE FUNCTION app.j32_deducted_allocations(p_org uuid,p_live uuid,p_env text,p_session uuid,p_run uuid) RETURNS uuid[]
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 SELECT x.user_id INTO actor FROM public.auth_sessions x WHERE x.id=p_session FOR SHARE;
 IF actor IS NULL OR actor IS DISTINCT FROM auth.uid() OR app.b056_member_paused(p_org,actor) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'stmt.view',false);
 RETURN ARRAY(SELECT al.id FROM public.utility_allocation_lines al
  WHERE al.org_id=p_org AND al.run_id=p_run AND app.j32_allocation_deducted(p_org,al.id) ORDER BY al.id);
END $$;
REVOKE ALL ON FUNCTION app.j32_deducted_allocations(uuid,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.j32_deducted_allocations(uuid,uuid,text,uuid,uuid) TO service_role;

-- First invoice preview/issuance already authorizes the lease and reads candidates in its
-- own transaction. This service-only filter returns at most one of those candidate IDs;
-- it exposes no prior settlement identity or amount and never broadens the caller's candidates.
CREATE FUNCTION app.j32_move_in_allocation(p_org uuid,p_lease uuid,p_candidates uuid[],p_lock boolean) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE run_id uuid; chosen uuid;
BEGIN
 IF p_lock THEN
  -- Same run-then-unit order as complete bill, settlement send and utility posting.
  FOR run_id IN SELECT DISTINCT al.run_id FROM public.utility_allocation_lines al
    WHERE al.org_id=p_org AND al.lease_id=p_lease AND al.id=ANY(p_candidates) ORDER BY al.run_id LOOP
   PERFORM pg_advisory_xact_lock(hashtext('utility-post:'||run_id::text));
  END LOOP;
  PERFORM pg_advisory_xact_lock(hashtext('utility-deposit-unit:'||l.unit_id::text))
   FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease;
 END IF;
 SELECT al.id INTO chosen FROM public.utility_allocation_lines al
  WHERE al.org_id=p_org AND al.lease_id=p_lease AND al.id=ANY(p_candidates)
   AND al.amount_minor>0 AND al.posted_invoice_line_id IS NULL
   AND NOT EXISTS(SELECT 1 FROM public.invoice_lines il WHERE il.org_id=p_org AND il.allocation_line_id=al.id)
   AND NOT app.j32_allocation_deducted(p_org,al.id)
  ORDER BY al.amount_minor DESC,al.id LIMIT 1;
 RETURN chosen;
END $$;
REVOKE ALL ON FUNCTION app.j32_move_in_allocation(uuid,uuid,uuid[],boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.j32_move_in_allocation(uuid,uuid,uuid[],boolean) TO service_role;

-- Same end evidence as the planner. A planned move-out alone does not establish actual departure for an active lease.
CREATE FUNCTION app.j32_postlease_end(p_org uuid,p_lease uuid,p_today date) RETURNS date
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN l.status::text='active' AND l.moved_out_on IS NULL AND l.terminated_on IS NULL THEN NULL
 ELSE coalesce(l.moved_out_on,l.terminated_on,n.planned_on,CASE WHEN l.status::text='ended' THEN l.end_date END) END
 FROM public.leases l JOIN public.properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id AND pr.archived_at IS NULL
 LEFT JOIN LATERAL app.read_effective_move_out_notice(p_org,p_lease,p_today) n ON true
 WHERE l.org_id=p_org AND l.id=p_lease AND l.status::text IN ('active','ended','terminated')
 AND coalesce(l.moved_out_on,l.terminated_on,n.planned_on,l.end_date)>=l.start_date
$$;
REVOKE ALL ON FUNCTION app.j32_postlease_end(uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.j32_postlease_rows(p_org uuid,p_lease uuid,p_settlement uuid,p_draft int,p_sent int) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE settlement_currency text; lease_end date;
BEGIN
 SELECT btrim(h.currency),app.j32_postlease_end(p_org,p_lease,(clock_timestamp() AT TIME ZONE o.timezone)::date)
 INTO settlement_currency,lease_end
 FROM app.deposit_settlement_records h JOIN public.organizations o ON o.id=h.org_id
 WHERE h.org_id=p_org AND h.lease_id=p_lease AND h.id=p_settlement;
 IF EXISTS(SELECT 1 FROM app.j32_electricity_registrations g WHERE g.org_id=p_org AND g.lease_id=p_lease
  AND btrim(g.currency)<>settlement_currency AND (app.j32_postlease_offerable(g,lease_end) OR app.j32_electricity_deducted(g.org_id,g.id))) THEN
  RAISE LOG 'mgt170_currency_mismatch';
 END IF;
 RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object(
  'registrationId',g.id,'periodStart',g.period_start,'periodEnd',g.period_end,'amountMinor',g.amount_minor::text,
  'currency',btrim(g.currency),'kwh',coalesce(g.calculation->>'kwh',trim_scale(al.allocated_usage)::text),
  'rateMinor',coalesce(g.calculation->>'unitPriceMinor',trim_scale(ru.rate_minor_per_unit)::text),
  'shared',coalesce(g.calculation->>'shared'='true',g.calculation->>'method'='even',false),
  'state',CASE WHEN p_draft IS NOT NULL THEN
    CASE WHEN EXISTS(SELECT 1 FROM app.deposit_settlement_lines x WHERE x.org_id=p_org AND x.settlement_id=p_settlement
     AND x.version_no=p_draft AND x.removed_at IS NULL AND x.source_electricity_registration_id=g.id) THEN 'added'
     ELSE 'unbilled' END
   WHEN app.j32_electricity_deducted(g.org_id,g.id) THEN 'deducted'
   ELSE 'sent_locked' END
 ) ORDER BY g.period_start,g.id),'[]'::jsonb)
 FROM app.j32_electricity_registrations g
 JOIN public.utility_allocation_runs ru ON ru.org_id=g.org_id AND ru.id=g.run_id
 JOIN public.utility_allocation_lines al ON al.org_id=g.org_id AND al.id=g.allocation_line_id
 WHERE g.org_id=p_org AND g.lease_id=p_lease AND btrim(g.currency)=settlement_currency
  AND (app.j32_postlease_offerable(g,lease_end) OR
   (app.j32_electricity_deducted(g.org_id,g.id) AND (p_draft IS NULL OR EXISTS (
    SELECT 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=p_settlement AND x.version_no=p_draft
     AND x.removed_at IS NULL AND x.source_electricity_registration_id=g.id)))));
END $$;
REVOKE ALL ON FUNCTION app.j32_postlease_rows(uuid,uuid,uuid,integer,integer) FROM PUBLIC,anon,authenticated,service_role;


ALTER TABLE app.b011_requests DROP CONSTRAINT b011_requests_op_check,
 ADD CONSTRAINT b011_requests_op_check CHECK(op IN ('open','save_line','remove_line','set_deposit','begin_correction','send','record_refund','record_topup','prepare_evidence','attach_evidence','record_deposit_receipt','correct_deposit_receipt','void_deposit_receipt','refresh_deposit','prepare_receipt_proof','cancel_correction','detach_evidence','restore_evidence','prepare_refund_proof','add_electricity'));
ALTER TABLE app.deposit_settlement_revisions DROP CONSTRAINT b011_revision_operation,
 ADD CONSTRAINT b011_revision_operation CHECK(operation IN ('open','save_line','remove_line','set_deposit','begin_correction','send','record_refund','record_topup','attach_evidence','add_line','update_line','record_deposit_receipt','correct_deposit_receipt','void_deposit_receipt','refresh_deposit','cancel_correction','detach_evidence','restore_evidence','add_electricity'));

CREATE OR REPLACE FUNCTION app.b011_lines_json(p_settlement uuid, p_version int, p_removed boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(jsonb_agg(CASE WHEN p_removed THEN
   jsonb_build_object('lineId',l.id,'copiedFromLineId',l.copied_from_line_id,'category',l.item_key,
    'priorAmountMinor',l.prior_amount_minor::text,'removedAt',l.removed_at,'sourceElectricityRegistrationId',l.source_electricity_registration_id)
  ELSE jsonb_build_object('lineId',l.id,'seq',l.seq,'category',l.item_key,'amountMinor',l.amount_minor::text,'note',l.reason,
    'priorAmountMinor',l.prior_amount_minor::text,'copiedFromLineId',l.copied_from_line_id,'sourceLeaseChargeId',l.source_lease_charge_id,'sourceElectricityRegistrationId',l.source_electricity_registration_id,'evidence',app.b011_evidence_json(l.id))
  END ORDER BY l.seq), '[]'::jsonb)
 FROM app.deposit_settlement_lines l
 WHERE l.settlement_id=p_settlement AND l.version_no=p_version
  AND (CASE WHEN p_removed THEN l.removed_at IS NOT NULL AND l.copied_from_line_id IS NOT NULL ELSE l.removed_at IS NULL END)
$$;

CREATE OR REPLACE FUNCTION app.b011_portal_evidence_lines(p_lines jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(jsonb_agg(CASE WHEN line ? 'evidence' THEN jsonb_set(line-'sourceElectricityRegistrationId','{evidence}',
   (SELECT coalesce(jsonb_agg(evidence - ARRAY['createdBy','handoverRecordId','handoverVersionId','handoverAttachmentId'] ORDER BY e_ord),'[]'::jsonb)
    FROM jsonb_array_elements(line->'evidence') WITH ORDINALITY e(evidence,e_ord)))
   ELSE line-'sourceElectricityRegistrationId' END ORDER BY l_ord),'[]'::jsonb)
 FROM jsonb_array_elements(p_lines) WITH ORDINALITY l(line,l_ord)
$$;

CREATE OR REPLACE FUNCTION app.b011_view(p_org uuid, p_live uuid, p_env text, p_session uuid, p_kind text, p_lease uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; staff boolean; h app.deposit_settlement_records; versions jsonb; refunds jsonb; topups jsonb; draft jsonb; agreed bigint;
BEGIN
 PERFORM app.b011_scope(p_org, p_live, p_env); -- scope/pin mismatch stays 42501 (as merged in lpq69); flag checked below
 SELECT x.user_id INTO actor FROM public.auth_sessions x
 WHERE x.id=p_session AND x.revoked_at IS NULL AND x.expires_at>clock_timestamp() FOR SHARE;
 IF actor IS NULL OR actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_kind IS NULL OR p_kind NOT IN ('staff','tenant','owner') OR p_lease IS NULL THEN
  RAISE EXCEPTION 'Invalid settlement view' USING ERRCODE='22023'; END IF;
 IF NOT app.b011_enabled(p_org, p_live, p_env) THEN RETURN NULL; END IF;
 staff := p_kind='staff';
 IF staff THEN
  IF app.b056_member_paused(p_org, actor) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  PERFORM public.b017_authorize(p_org, actor, p_session, 'pay.record', false);
  PERFORM app.b011_recheck(p_live, p_session, actor);
 ELSIF p_kind='tenant' THEN
  IF NOT EXISTS (SELECT 1 FROM public.lease_parties lp
   JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   JOIN public.leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id
   WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND c.user_id=actor AND c.archived_at IS NULL
    AND l.status::text<>'draft') THEN
   RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 ELSE
  IF NOT EXISTS (SELECT 1 FROM public.leases l
   JOIN public.property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id
   JOIN public.contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
   JOIN public.organizations o ON o.id=po.org_id
   WHERE l.org_id=p_org AND l.id=p_lease
    AND c.user_id=actor AND c.is_owner AND c.archived_at IS NULL
    AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
    AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)) THEN
   RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 END IF;
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.status<>'void';
 IF h.id IS NULL OR (NOT staff AND h.sent_version = 0) THEN RETURN NULL; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('versionNo',v.version_no,'receiptSourceRevision',v.receipt_source_revision::text,'sentAt',v.sent_at,'depositMinor',v.deposit_held_minor::text,
   'totalMinor',v.total_deduction_minor::text,'refundDueMinor',v.refund_due_minor::text,'topupDueMinor',v.topup_due_minor::text,
   'lines',CASE WHEN staff THEN v.lines ELSE app.b011_portal_evidence_lines(v.lines) END,
   'removed',CASE WHEN staff THEN v.removed ELSE app.b011_portal_evidence_lines(v.removed) END) ORDER BY v.version_no),'[]'::jsonb)
 INTO versions FROM app.deposit_settlement_versions v WHERE v.org_id=p_org AND v.lease_id=p_lease AND v.settlement_id=h.id;
 SELECT coalesce(jsonb_agg(CASE WHEN staff THEN jsonb_build_object('amountMinor',p.amount_minor::text,'paidOn',p.paid_on::text,'method',p.method)
   ELSE jsonb_build_object('amountMinor',p.amount_minor::text,'paidOn',p.paid_on::text) END ORDER BY p.reported_at,p.id),'[]'::jsonb)
 INTO refunds FROM app.deposit_settlement_payments p
 WHERE p.org_id=p_org AND p.lease_id=p_lease AND p.settlement_id=h.id AND p.direction='refund';
 SELECT coalesce(jsonb_agg(jsonb_build_object('amountMinor',t.amount_minor::text,'receivedOn',t.received_on::text)
   ORDER BY t.received_on,t.created_at,t.id),'[]'::jsonb)
 INTO topups FROM app.deposit_settlement_topups t WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.settlement_id=h.id;
 IF staff THEN
  SELECT l.deposit_amount_minor INTO agreed FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease;
  IF h.draft_version IS NOT NULL THEN
   draft := jsonb_build_object('versionNo',h.draft_version,'revision',h.document_revision,'receiptSourceRevision',h.receipt_source_revision::text)
    || jsonb_build_object('snapshot',app.b011_snapshot(h.id,h.draft_version));
  END IF;
 END IF;
 -- Money reader's any-party admission is unchanged; photo descriptors use handover's narrower gate.
 IF p_kind='tenant' AND NOT EXISTS(SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
  WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND c.user_id=actor AND c.is_tenant AND c.archived_at IS NULL AND lp.role IN ('primary','co_tenant')) THEN
  SELECT coalesce(jsonb_agg(jsonb_set(v,'{lines}',(SELECT coalesce(jsonb_agg(l-'evidence'),'[]'::jsonb) FROM jsonb_array_elements(v->'lines') l))),'[]'::jsonb)
   INTO versions FROM jsonb_array_elements(versions) v;
 END IF;
 RETURN jsonb_build_object('settlementId',h.id,'leaseId',p_lease,'status',h.status,'currency',btrim(h.currency),'minorUnit',h.minor_unit,
  'sentVersion',h.sent_version,'revision',CASE WHEN staff THEN h.document_revision END,
  'agreedDepositMinor',CASE WHEN staff THEN agreed::text END,'versions',versions,'position',app.b011_position(h.id),
  'refunds',refunds,'topups',topups,'draft',draft,'canEdit',staff) || CASE WHEN staff AND app.j32_flag_on(p_org,'full_bill_v1') THEN
  jsonb_build_object('postLeaseElectricity',app.j32_postlease_rows(p_org,p_lease,h.id,h.draft_version,h.sent_version)) ELSE '{}'::jsonb END;
END $$;

CREATE OR REPLACE FUNCTION app.b011_edit_draft(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
 p_settlement uuid, p_expected_revision bigint, p_op text, p_line uuid, p_category text, p_amount_minor bigint, p_note text,
 p_source_charge uuid, p_deposit_minor bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; ln app.deposit_settlement_lines; src app.deposit_settlement_lines;
 charge_ok boolean := false; payload jsonb; prior jsonb; answer jsonb; v int; rev bigint; cat text; note text; live_count int;
 new_line uuid; next_seq int; event text; old_row jsonb; new_row jsonb; row_table text := 'deposit_settlement_lines'; row_key text; source record; g app.j32_electricity_registrations;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_op='add_electricity' AND NOT app.j32_flag_on(p_org,'full_bill_v1') THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' OR (p_op='add_electricity' AND f.key='full_bill_v1') ORDER BY f.key FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_op='add_electricity' AND NOT app.j32_flag_on(p_org,'full_bill_v1') THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 IF p_op='add_electricity' THEN
  PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR SHARE;
 ELSE
  PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 END IF;
 PERFORM 1 FROM app.deposit_receipt_state WHERE org_id=p_org AND lease_id=p_lease FOR SHARE;
 PERFORM 1 FROM app.deposit_receipt_heads WHERE org_id=p_org AND lease_id=p_lease ORDER BY receipt_id FOR SHARE;
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_settlement FOR UPDATE;
 IF h.draft_version IS NOT NULL THEN
  PERFORM 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.draft_version ORDER BY x.id FOR UPDATE;
 END IF;
 IF p_op='begin_correction' AND h.sent_version > 0 THEN
  PERFORM 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version ORDER BY x.id FOR KEY SHARE;
  PERFORM 1 FROM public.lease_charges c WHERE c.org_id=p_org AND c.lease_id=p_lease AND c.id IN
   (SELECT x.source_lease_charge_id FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version AND x.removed_at IS NULL)
   ORDER BY c.id FOR KEY SHARE;
 END IF;
 IF p_source_charge IS NOT NULL AND p_op='save_line' THEN
  SELECT true INTO charge_ok FROM public.lease_charges c WHERE c.org_id=p_org AND c.lease_id=p_lease AND c.id=p_source_charge FOR KEY SHARE;
 END IF;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 PERFORM public.b017_authorize(p_org, a.actor, p_session, 'leases.edit', false);
 IF p_request IS NULL OR p_lease IS NULL OR p_settlement IS NULL OR p_op IS NULL
   OR p_op NOT IN ('save_line','remove_line','set_deposit','begin_correction','cancel_correction','add_electricity') THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 cat := btrim(p_category); note := coalesce(btrim(p_note),'');
 payload := jsonb_build_object('lease',p_lease,'expectedRevision',p_expected_revision::text,'line',p_line,'category',cat,
  'amount',p_amount_minor::text,'note',note,'sourceCharge',p_source_charge,'deposit',p_deposit_minor::text);
 IF p_op='add_electricity' THEN
  payload:=jsonb_build_object('lease',p_lease,'registration',p_line,'expectedRevision',p_expected_revision::text);
 END IF;
 prior := app.b011_replay(p_org, p_request, p_op, a.actor, p_settlement, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 SELECT * INTO source FROM app.b011_receipt_total(p_org,p_lease);
 IF p_op='set_deposit' THEN RETURN '{"status":"invalid"}'; END IF;
 IF h.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF p_expected_revision IS DISTINCT FROM h.document_revision THEN
  RETURN jsonb_build_object('status','stale','revision',h.document_revision); END IF;
 rev := h.document_revision + 1;
 IF p_op='cancel_correction' THEN
  IF h.status<>'confirmed' OR h.sent_version<1 OR h.draft_version IS NULL THEN RETURN '{"status":"state"}'::jsonb; END IF;
  v:=h.draft_version;
  -- Cancellation revision is append-only and fences the narrowly scoped DELETE triggers below.
  INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
  VALUES(p_org,p_lease,h.id,rev,p_op,app.b011_snapshot(h.id,v),a.actor,v);
  INSERT INTO app.b011_cancelled_uploads(id,org_id,settlement_id,storage_path)
  SELECT id,org_id,settlement_id,storage_path FROM app.b011_settlement_upload_intents
   WHERE org_id=p_org AND settlement_id=h.id AND version_no=v;
  DELETE FROM app.deposit_settlement_evidence WHERE org_id=p_org AND settlement_id=h.id AND version_no=v;
  DELETE FROM app.b011_evidence_assets ea WHERE ea.org_id=p_org AND ea.settlement_id=h.id
   AND EXISTS(SELECT 1 FROM app.deposit_settlement_lines dl WHERE dl.id=ea.origin_line_id AND dl.settlement_id=h.id AND dl.version_no=v);
  DELETE FROM app.b011_settlement_upload_intents WHERE org_id=p_org AND settlement_id=h.id AND version_no=v;
  DELETE FROM app.deposit_settlement_lines WHERE org_id=p_org AND settlement_id=h.id AND version_no=v;
  UPDATE app.deposit_settlement_records SET draft_version=NULL,draft_deposit_minor=NULL,document_revision=rev WHERE id=h.id;
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
  VALUES(p_org,a.actor,a.native_role,'deposit_settlement_records',h.id::text,'update','deposit_settlement_correction_cancelled',
   jsonb_build_object('discardedVersion',v,'sentVersion',h.sent_version,'revision',rev),p_request::text,clock_timestamp());
  answer:=jsonb_build_object('status','saved','settlementId',h.id,'revision',rev,'draftVersion',NULL,'versionNo',h.sent_version,'cancelled',true);
  INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer)
  VALUES(p_org,p_request,p_op,a.actor,h.id,payload,answer);
  PERFORM app.b011_recheck(p_live,p_session,a.actor);
  RETURN answer || '{"replayed":false}'::jsonb;
 ELSIF p_op='begin_correction' THEN
  IF h.status <> 'confirmed' OR h.draft_version IS NOT NULL THEN RETURN '{"status":"state"}'::jsonb; END IF;
  v := h.sent_version + 1;
  UPDATE app.deposit_settlement_records SET draft_version=v, draft_deposit_minor=source.amount, receipt_source_revision=source.revision, document_revision=rev
   WHERE id=h.id;
  INSERT INTO app.deposit_settlement_lines(org_id,lease_id,settlement_id,seq,item_key,amount_minor,currency,reason,
   source_lease_charge_id,source_electricity_registration_id,prior_amount_minor,created_by,version_no,copied_from_line_id)
  SELECT x.org_id,x.lease_id,x.settlement_id,x.seq,x.item_key,x.amount_minor,x.currency,x.reason,x.source_lease_charge_id,x.source_electricity_registration_id,
   x.amount_minor,a.actor,v,x.id
  FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version AND x.removed_at IS NULL ORDER BY x.seq;
  -- Immutable assets are shared; no pre-lock of assets or handover records.
  INSERT INTO app.deposit_settlement_evidence(org_id,lease_id,settlement_id,line_id,version_no,asset_id,kind,handover_attachment_id,created_by,copied_from_evidence_id)
  SELECT l.org_id,l.lease_id,l.settlement_id,l.id,v,e.asset_id,e.kind,e.handover_attachment_id,a.actor,e.id
  FROM app.deposit_settlement_lines l JOIN app.deposit_settlement_evidence e ON e.line_id=l.copied_from_line_id
  WHERE l.settlement_id=h.id AND l.version_no=v AND e.detached_at IS NULL ORDER BY l.id,e.id;
  event := 'deposit_settlement_correction_started'; row_table := 'deposit_settlement_records'; row_key := h.id::text;
  new_row := jsonb_build_object('draftVersion',v,'depositMinor',source.amount::text,'revision',rev);
 ELSE
  IF h.draft_version IS NULL THEN
   RETURN jsonb_build_object('status',CASE WHEN p_op='add_electricity' THEN 'invalid' ELSE 'state' END);
  END IF;
  v := h.draft_version;
  IF p_op='set_deposit' THEN
   IF p_deposit_minor IS NULL OR p_deposit_minor < 0 OR p_deposit_minor > 1000000000000000 THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
   UPDATE app.deposit_settlement_records SET draft_deposit_minor=p_deposit_minor, document_revision=rev WHERE id=h.id;
   event := 'deposit_settlement_deposit_set'; row_table := 'deposit_settlement_records'; row_key := h.id::text;
   old_row := jsonb_build_object('depositMinor',h.draft_deposit_minor::text);
   new_row := jsonb_build_object('depositMinor',p_deposit_minor::text,'version',v,'revision',rev);
  ELSIF p_op='remove_line' THEN
   SELECT * INTO ln FROM app.deposit_settlement_lines x WHERE x.id=p_line AND x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
   IF ln.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
   UPDATE app.deposit_settlement_lines SET removed_at=clock_timestamp() WHERE id=ln.id;
   UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
   event := 'deposit_settlement_line_removed'; row_key := ln.id::text;
   old_row := jsonb_build_object('category',ln.item_key,'amountMinor',ln.amount_minor::text,'sourceElectricityRegistrationId',ln.source_electricity_registration_id);
   new_row := jsonb_build_object('removed',true,'version',v,'revision',rev);
  ELSIF p_op='add_electricity' THEN
   -- Registration and settlement are scoped again inside the existing lease/request lock.
   SELECT r.* INTO g FROM app.j32_electricity_registrations r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_line;
   IF g.id IS NULL THEN RETURN '{"status":"invalid"}'; END IF;
   PERFORM pg_advisory_xact_lock(hashtext('utility-post:'||g.run_id::text));
   SELECT r.* INTO g FROM app.j32_electricity_registrations r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_line FOR UPDATE;
   IF g.id IS NOT NULL AND g.currency<>h.currency THEN
    RAISE LOG 'mgt170_currency_mismatch';
    RETURN '{"status":"invalid"}';
   END IF;
   IF g.id IS NULL OR g.amount_minor<=0
    OR NOT coalesce(app.j32_postlease_offerable(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org))),false)
    OR EXISTS(SELECT 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v
      AND x.removed_at IS NULL AND x.source_electricity_registration_id=g.id) THEN RETURN '{"status":"invalid"}'; END IF;
   PERFORM app.b011_recheck(p_live,p_session,a.actor);
   PERFORM public.b017_authorize(p_org,a.actor,p_session,'leases.edit',false);
   SELECT count(*) INTO live_count FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
   IF live_count>=200 THEN RETURN '{"status":"invalid"}'; END IF;
   SELECT coalesce(max(x.seq),0)+1 INTO next_seq FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v;
   cat:='電費';
   note:=to_char(g.period_start,'FMMM/FMDD')||'–'||to_char(g.period_end,'FMMM/FMDD')||'，'||
    CASE WHEN coalesce(g.calculation->>'shared'='true',g.calculation->>'method'='even',false) THEN '分攤'
    ELSE coalesce(g.calculation->>'kwh',(SELECT trim_scale(al.allocated_usage)::text FROM public.utility_allocation_lines al WHERE al.org_id=g.org_id AND al.id=g.allocation_line_id))||' 度' END;
   INSERT INTO app.deposit_settlement_lines(org_id,lease_id,settlement_id,seq,item_key,amount_minor,currency,reason,
    source_electricity_registration_id,created_by,version_no)
   VALUES(p_org,p_lease,h.id,next_seq,cat,g.amount_minor,h.currency,note,g.id,a.actor,v) RETURNING id INTO new_line;
   UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
   event:='deposit_settlement_line_saved'; row_key:=new_line::text;
   new_row:=jsonb_build_object('category',cat,'amountMinor',g.amount_minor::text,'note',note,'version',v,'revision',rev,'sourceElectricityRegistrationId',g.id);
  ELSE -- save_line
   IF cat IS NULL OR char_length(cat) NOT BETWEEN 1 AND 180 OR p_amount_minor IS NULL OR p_amount_minor < 1
     OR p_amount_minor > 1000000000000000 OR char_length(note) > 4000 OR (p_source_charge IS NOT NULL AND NOT coalesce(charge_ok,false)) THEN
    RETURN '{"status":"invalid"}'::jsonb; END IF;
   IF p_line IS NULL THEN
    SELECT count(*) INTO live_count FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
    IF live_count >= 200 THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
    SELECT coalesce(max(x.seq),0)+1 INTO next_seq FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v;
    INSERT INTO app.deposit_settlement_lines(org_id,lease_id,settlement_id,seq,item_key,amount_minor,currency,reason,
     source_lease_charge_id,created_by,version_no)
    VALUES (p_org,p_lease,h.id,next_seq,cat,p_amount_minor,h.currency,note,p_source_charge,a.actor,v) RETURNING id INTO new_line;
    event := 'deposit_settlement_line_saved'; row_key := new_line::text;
    new_row := jsonb_build_object('category',cat,'amountMinor',p_amount_minor::text,'note',note,'version',v,'revision',rev);
   ELSE
    SELECT * INTO ln FROM app.deposit_settlement_lines x WHERE x.id=p_line AND x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
    IF ln.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
    SELECT * INTO src FROM app.deposit_settlement_lines x WHERE x.id=ln.copied_from_line_id;
    UPDATE app.deposit_settlement_lines SET item_key=cat, amount_minor=p_amount_minor, reason=note, source_lease_charge_id=p_source_charge,
     corrected_at=CASE WHEN src.id IS NOT NULL AND (src.amount_minor<>p_amount_minor OR src.item_key<>cat OR src.reason<>note
       OR src.source_lease_charge_id IS DISTINCT FROM p_source_charge) THEN clock_timestamp() END
    WHERE id=ln.id;
    new_line := ln.id; event := 'deposit_settlement_line_saved'; row_key := ln.id::text;
    old_row := jsonb_build_object('category',ln.item_key,'amountMinor',ln.amount_minor::text,'note',ln.reason);
    new_row := jsonb_build_object('category',cat,'amountMinor',p_amount_minor::text,'note',note,'version',v,'revision',rev);
   END IF;
   UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
  END IF;
 END IF;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES (p_org,p_lease,h.id,rev,p_op,app.b011_snapshot(h.id,v),a.actor,v);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id,occurred_at)
 VALUES (p_org,a.actor,a.native_role,row_table,row_key,CASE WHEN old_row IS NULL AND p_op IN ('save_line','add_electricity') THEN 'insert' ELSE 'update' END::public.audit_action,
  event,old_row,new_row,p_request::text,clock_timestamp());
 answer := jsonb_build_object('status','saved','settlementId',h.id,'revision',rev,'draftVersion',v,'lineId',new_line);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer) VALUES (p_org,p_request,p_op,a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live, p_session, a.actor);
 RETURN answer || '{"replayed":false}'::jsonb;
END $$;

CREATE OR REPLACE FUNCTION app.b011_send(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
 p_settlement uuid, p_expected_revision bigint, p_expected_deposit_minor bigint, p_expected_total_minor bigint, p_expected_line_count int, p_expected_source_revision bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; payload jsonb; prior jsonb; answer jsonb; v int; rev bigint;
 d bigint; t numeric; n int; lines jsonb; removed jsonb; source record; run uuid;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 PERFORM 1 FROM app.deposit_receipt_state WHERE org_id=p_org AND lease_id=p_lease FOR SHARE;
 PERFORM 1 FROM app.deposit_receipt_heads WHERE org_id=p_org AND lease_id=p_lease ORDER BY receipt_id FOR SHARE;
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_settlement FOR UPDATE;
 IF h.draft_version IS NOT NULL THEN
  PERFORM 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.draft_version ORDER BY x.id FOR UPDATE;
 END IF;
 PERFORM 1 FROM public.currencies c WHERE c.code=btrim(h.currency) FOR KEY SHARE;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 PERFORM public.b017_authorize(p_org, a.actor, p_session, 'leases.edit', false);
 IF p_request IS NULL OR p_lease IS NULL OR p_settlement IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 payload := jsonb_build_object('lease',p_lease,'expectedRevision',p_expected_revision::text,'deposit',p_expected_deposit_minor::text,
  'total',p_expected_total_minor::text,'lineCount',p_expected_line_count,'receiptSourceRevision',p_expected_source_revision::text);
 prior := app.b011_replay(p_org, p_request, 'send', a.actor, p_settlement, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 SELECT * INTO source FROM app.b011_receipt_total(p_org,p_lease);
 IF h.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF h.draft_version IS NULL THEN RETURN '{"status":"state"}'::jsonb; END IF;
 v := h.draft_version; d := h.draft_deposit_minor;
 -- Same run lock as monthly issue and registration withdrawal; lock in deterministic order.
 FOR run IN SELECT DISTINCT g.run_id FROM app.deposit_settlement_lines x
  JOIN app.j32_electricity_registrations g ON g.org_id=x.org_id AND g.id=x.source_electricity_registration_id
  WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL ORDER BY g.run_id LOOP
  PERFORM pg_advisory_xact_lock(hashtext('utility-post:'||run::text));
 END LOOP;
 PERFORM pg_advisory_xact_lock(hashtext('utility-deposit-unit:'||l.unit_id::text))
 FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease
 AND EXISTS (SELECT 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v
  AND x.removed_at IS NULL AND x.source_electricity_registration_id IS NOT NULL);
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 PERFORM public.b017_authorize(p_org,a.actor,p_session,'leases.edit',false);
 IF EXISTS(SELECT 1 FROM app.deposit_settlement_lines x LEFT JOIN app.j32_electricity_registrations g
   ON g.org_id=x.org_id AND g.lease_id=x.lease_id AND g.id=x.source_electricity_registration_id
   WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL
   AND x.source_electricity_registration_id IS NOT NULL
   AND (g.id IS NULL OR NOT app.j32_registration_current(g) OR NOT app.j32_registration_unbilled(g)
    OR btrim(g.currency)<>btrim(h.currency)
    OR (NOT app.j32_electricity_deducted(g.org_id,g.id) AND NOT coalesce(app.j32_postlease_offerable(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org))),false)))) THEN
  RETURN jsonb_build_object('status','stale','revision',h.document_revision);
 END IF;
 SELECT coalesce(sum(x.amount_minor),0), count(*) INTO t, n FROM app.deposit_settlement_lines x
  WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
 IF t > 1000000000000000 THEN RETURN jsonb_build_object('status','invalid','reason','total_cap'); END IF;
 IF p_expected_source_revision IS DISTINCT FROM source.revision OR h.receipt_source_revision IS DISTINCT FROM source.revision OR d IS DISTINCT FROM source.amount OR p_expected_revision IS DISTINCT FROM h.document_revision OR p_expected_deposit_minor IS DISTINCT FROM d
   OR p_expected_total_minor IS DISTINCT FROM t::bigint OR p_expected_line_count IS DISTINCT FROM n THEN
  RETURN jsonb_build_object('status','stale','revision',h.document_revision,'depositMinor',d::text,'totalMinor',t::text,'lineCount',n);
 END IF;
 rev := h.document_revision + 1;
 lines := app.b011_lines_json(h.id, v, false); removed := app.b011_lines_json(h.id, v, true);
 INSERT INTO app.deposit_settlement_versions(org_id,lease_id,settlement_id,version_no,deposit_held_minor,total_deduction_minor,
  refund_due_minor,topup_due_minor,currency,minor_unit,line_count,lines,removed,request_id,sent_by,receipt_source_revision)
 VALUES (p_org,p_lease,h.id,v,d,t::bigint,greatest(d - t::bigint,0),greatest(t::bigint - d,0),btrim(h.currency),h.minor_unit,n,lines,removed,
  p_request,a.actor,source.revision);
 UPDATE app.deposit_settlement_records SET status='confirmed', sent_version=v, draft_version=NULL, deposit_held_minor=d,
  confirmed_total_deduction_minor=t::bigint, confirmed_at=clock_timestamp(), draft_deposit_minor=NULL, document_revision=rev
 WHERE id=h.id;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES (p_org,p_lease,h.id,rev,'send',app.b011_snapshot(h.id,v),a.actor,v);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
 VALUES (p_org,a.actor,a.native_role,'deposit_settlement_records',h.id::text,'update','deposit_settlement_sent',
  jsonb_build_object('version',v,'depositMinor',d::text,'totalMinor',t::text,'lineCount',n,'revision',rev),p_request::text,clock_timestamp());
 answer := jsonb_build_object('status','saved','settlementId',h.id,'revision',rev,'versionNo',v,'position',app.b011_position(h.id));
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer) VALUES (p_org,p_request,'send',a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live, p_session, a.actor);
 RETURN answer || '{"replayed":false}'::jsonb;
END $$;

CREATE OR REPLACE FUNCTION app.j32_full_bill_plan(p_org uuid, p_lease uuid, p_month date, p_today date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  l record; v_month_end date; v_end date; v_start date; v_pend date; v_days integer; v_planned date; v_existing record; v_missing_kind text;
  v_place text; v_tenant text; v_payer uuid; v_payers integer; v_reason text; v_due date; v_max integer; v_day integer;
  v_rent bigint; v_rent_basis text; v_live_cover boolean; v_any_dead boolean; v_stop boolean; v_occurrence boolean;
  v_unknown boolean; v_invoices uuid[]; v_parts jsonb := '[]'::jsonb; v_total numeric := 0; v_first boolean;
  v_method text; v_receipt record; v_receipt_rows integer; c record; e record;
  v_past_end boolean; v_late boolean := false;
BEGIN
  IF p_org IS NULL OR p_lease IS NULL OR p_month IS NULL OR p_today IS NULL OR NOT pg_catalog.isfinite(p_month) OR extract(day FROM p_month) <> 1 THEN
    RAISE EXCEPTION 'invalid plan input' USING ERRCODE = '22023';
  END IF;
  v_month_end := (p_month + interval '1 month')::date - 1;
  SELECT x.*, pr.name AS property_name, pr.archived_at AS property_archived, pr.currency AS property_currency, o.environment::text AS environment, u.label AS unit_label, r.label AS room_label,
         coalesce(r.electricity_method, u.electricity_method) AS elec_method
    INTO l
    FROM public.leases x
    JOIN public.organizations o ON o.id = x.org_id
    JOIN public.properties pr ON pr.org_id = x.org_id AND pr.id = x.property_id
    JOIN public.units u ON u.org_id = x.org_id AND u.id = x.unit_id
    LEFT JOIN public.rooms r ON r.org_id = x.org_id AND r.id = x.target_room_id
   WHERE x.org_id = p_org AND x.id = p_lease;
  IF NOT FOUND OR l.property_archived IS NOT NULL OR l.status::text NOT IN ('active', 'ended', 'terminated') OR l.start_date > v_month_end THEN RETURN NULL; END IF;

  -- End evidence (plan §9 Q1 default): the actual move-out, the termination date, the tenant's planned move-out, and
  -- for an ended lease its end date. An active lease past its contractual end with none of these keeps full months.
  SELECT n.planned_on INTO v_planned FROM app.read_effective_move_out_notice(p_org, p_lease, p_today) n;
  v_end := coalesce(l.moved_out_on, l.terminated_on, v_planned, CASE WHEN l.status::text = 'ended' THEN l.end_date END);
  IF l.status::text IN ('ended', 'terminated') AND v_end IS NULL THEN v_reason := 'end_unknown';
  ELSIF v_end IS NOT NULL AND v_end < l.start_date THEN v_reason := 'date_conflict';
  END IF;
  IF v_reason IS NULL AND v_end IS NOT NULL AND v_end < p_month THEN
    IF l.status::text = 'active' AND l.moved_out_on IS NULL AND l.terminated_on IS NULL THEN
      -- An overdue planned move-out is not recorded departure evidence. Never silently omit the active lease.
      v_reason := 'move_out_unconfirmed';
    ELSE
      -- Preserve unresolved registrations after occupancy ends, but never invoice them here.
      IF NOT EXISTS (SELECT 1 FROM app.j32_electricity_registrations g
        WHERE g.org_id = p_org AND g.lease_id = p_lease AND g.period_end < p_month
          AND (app.j32_registration_unbilled(g) OR app.j32_allocation_deducted(g.org_id,g.allocation_line_id))) THEN RETURN NULL; END IF;
      v_reason := CASE WHEN EXISTS (SELECT 1 FROM app.j32_electricity_registrations g WHERE g.org_id=p_org AND g.lease_id=p_lease
        AND g.period_end<p_month AND app.j32_postlease_offerable(g,app.j32_postlease_end(p_org,p_lease,p_today)) AND NOT app.j32_allocation_deducted(g.org_id,g.allocation_line_id)
        AND btrim(g.currency)=btrim(l.currency))
       THEN 'electricity_after_lease_end'
       WHEN EXISTS (SELECT 1 FROM app.j32_electricity_registrations g WHERE g.org_id=p_org AND g.lease_id=p_lease
         AND g.period_end<p_month AND app.j32_registration_unbilled(g) AND NOT app.j32_allocation_deducted(g.org_id,g.allocation_line_id))
       THEN 'electricity_changed' ELSE 'deducted_from_deposit' END;
    END IF;
    v_late := true;
  END IF;
  IF v_reason IS NOT NULL AND NOT v_late THEN v_end := NULL; END IF;  -- unusable end evidence: the row is unsupported; ranges use the month
  -- CoS 2026-12-06 Q1: an active lease past its contractual end with no end evidence keeps full months, and its row says so.
  v_past_end := l.status::text = 'active' AND v_end IS NULL AND l.end_date IS NOT NULL AND l.end_date < v_month_end;
  v_start := greatest(p_month, l.start_date);
  v_pend := CASE WHEN v_end IS NULL THEN v_month_end ELSE least(v_month_end, v_end) END;
  v_days := v_pend - v_start + 1;

  v_place := l.property_name || ' ' || l.unit_label || coalesce(' ' || l.room_label, '');
  SELECT pg_catalog.count(*)::integer, pg_catalog.min(c2.display_name), (pg_catalog.array_agg(c2.id ORDER BY lp.id))[1]
    INTO v_payers, v_tenant, v_payer
    FROM public.lease_parties lp LEFT JOIN public.contacts c2 ON c2.org_id = lp.org_id AND c2.id = lp.contact_id
   WHERE lp.org_id = p_org AND lp.lease_id = p_lease AND lp.role = 'primary';
  IF v_payers = 1 AND NOT EXISTS (SELECT 1 FROM public.contacts c3 WHERE c3.org_id = p_org AND c3.id = v_payer
      AND c3.is_tenant AND c3.archived_at IS NULL AND pg_catalog.btrim(c3.display_name) <> '') THEN v_reason := coalesce(v_reason, 'payer_unusable'); END IF;
  IF v_payers <> 1 THEN v_reason := coalesce(v_reason, CASE WHEN v_payers = 0 THEN 'payer_missing' ELSE 'payer_ambiguous' END); v_tenant := CASE WHEN v_payers = 0 THEN NULL ELSE v_tenant END; END IF;

  v_first := NOT EXISTS (SELECT 1 FROM public.invoices i JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
                          WHERE i.org_id = p_org AND i.lease_id = p_lease AND il.charge_type IN ('rent', 'deposit'))
         AND NOT EXISTS (SELECT 1 FROM app.b008_monthly_rent_occurrences o WHERE o.org_id = p_org AND o.lease_id = p_lease);
  IF v_late THEN
    SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('kind', 'electricity', 'state', CASE WHEN app.j32_allocation_deducted(g.org_id,g.allocation_line_id) THEN 'deducted_from_deposit' ELSE 'pending_confirmation' END, 'amountMinor', NULL,
      'sourceId', g.id, 'periodStart', g.period_start, 'periodEnd', g.period_end,
      'reasonCode', CASE WHEN app.j32_allocation_deducted(g.org_id,g.allocation_line_id) THEN 'deducted_from_deposit' WHEN v_reason='move_out_unconfirmed' THEN v_reason ELSE 'electricity_after_lease_end' END, 'calculation', NULL) ORDER BY g.period_start, g.id), '[]'::jsonb)
      INTO v_parts FROM app.j32_electricity_registrations g
      WHERE g.org_id = p_org AND g.lease_id = p_lease AND g.period_end < p_month
        AND (CASE WHEN v_reason='move_out_unconfirmed' THEN NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id=g.org_id AND il.allocation_line_id=g.allocation_line_id) ELSE app.j32_registration_unbilled(g) OR app.j32_allocation_deducted(g.org_id,g.allocation_line_id) END);
    RETURN app.j32_plan_row(p_org, p_month, l.id, l.property_id, v_place, v_tenant, 'unsupported', v_reason, l.currency, NULL, NULL,
      false, v_end, NULL, v_parts, NULL, NULL, false, v_payer, NULL, l.environment);
  END IF;

  -- Existing rent coverage for the occupied days of this month (Q8, Q11). A move-in rent line without a period covers
  -- the move-in month; any other rent line without a period makes the history unknown.
  v_unknown := EXISTS (SELECT 1 FROM public.invoices i JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
     WHERE i.org_id = p_org AND i.lease_id = p_lease AND il.charge_type = 'rent'
       AND (il.service_period IS NULL OR pg_catalog.isempty(il.service_period)) AND i.source <> 'move_in');
  WITH rent AS (
    SELECT i.id, i.status::text AS status,
           CASE WHEN il.service_period IS NULL OR pg_catalog.isempty(il.service_period)
                THEN pg_catalog.daterange(pg_catalog.date_trunc('month', l.start_date)::date, ((pg_catalog.date_trunc('month', l.start_date) + interval '1 month')::date), '[)')
                ELSE il.service_period END AS period
      FROM public.invoices i JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
     WHERE i.org_id = p_org AND i.lease_id = p_lease AND il.charge_type = 'rent'
       AND (il.service_period IS NOT NULL AND NOT pg_catalog.isempty(il.service_period) OR i.source = 'move_in'))
  SELECT coalesce(pg_catalog.range_agg(period * pg_catalog.daterange(p_month, v_month_end, '[]')) FILTER (WHERE status IN ('open', 'partially_paid', 'paid'))
                  @> pg_catalog.daterange(v_start, v_pend, '[]'), false),
         coalesce(pg_catalog.bool_or(status IN ('void', 'written_off')), false),
         pg_catalog.array_agg(DISTINCT id ORDER BY id) FILTER (WHERE status IN ('open', 'partially_paid', 'paid'))
    INTO v_live_cover, v_any_dead, v_invoices
    FROM rent WHERE period && pg_catalog.daterange(p_month, v_month_end, '[]');
  v_stop := EXISTS (SELECT 1 FROM app.b124_invoice_stops s WHERE s.org_id = p_org AND s.lease_id = p_lease AND s.bill_month = p_month);
  v_occurrence := EXISTS (SELECT 1 FROM app.b008_monthly_rent_occurrences o WHERE o.org_id = p_org AND o.lease_id = p_lease AND o.month_start = p_month);

  -- Historical live coverage in another currency is not a TWD complete bill.
  IF v_live_cover AND EXISTS (SELECT 1 FROM public.invoices i WHERE i.org_id = p_org AND i.id = ANY(v_invoices)
      AND pg_catalog.btrim(i.currency) <> pg_catalog.btrim(l.currency)) THEN
    v_reason := coalesce(v_reason, 'currency_mismatch');
    v_live_cover := false;
  END IF;
  IF v_live_cover AND pg_catalog.btrim(l.currency) = 'TWD' AND NOT v_stop AND NOT v_any_dead AND pg_catalog.cardinality(v_invoices) = 1 AND v_reason IS DISTINCT FROM 'date_conflict' THEN  -- a live bill already carries this month's rent: show it whatever else changed since
    SELECT i.bill_to_contact_id, i.currency, i.due_date, i.source INTO v_existing
      FROM public.invoices i WHERE i.org_id = p_org AND i.id = v_invoices[1];
    -- generated: the stored lines of the live bills carrying this month's rent, grouped into the four columns.
    SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('kind', k.kind, 'state', 'already_issued', 'amountMinor', k.amount::text, 'sourceId', v_invoices[1], 'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', NULL, 'calculation', NULL) ORDER BY k.ord), '[]'::jsonb),
           coalesce(pg_catalog.sum(k.amount), 0)
      INTO v_parts, v_total
      FROM (SELECT CASE il.charge_type::text WHEN 'rent' THEN 'rent' WHEN 'utility' THEN 'electricity' WHEN 'deposit' THEN 'deposit' ELSE 'other' END AS kind,
                   pg_catalog.min(CASE il.charge_type::text WHEN 'rent' THEN 1 WHEN 'utility' THEN 2 WHEN 'deposit' THEN 3 ELSE 4 END) AS ord,
                   pg_catalog.sum(il.amount_minor::numeric) AS amount
              FROM public.invoice_lines il WHERE il.org_id = p_org AND il.invoice_id = ANY(v_invoices)
             GROUP BY 1) k;
    -- Missing columns stay null. A pilot rent-only invoice never receives a supplement.
    FOREACH v_missing_kind IN ARRAY ARRAY['electricity', 'deposit', 'other'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_parts) p WHERE p ->> 'kind' = v_missing_kind) THEN
        v_parts := v_parts || pg_catalog.jsonb_build_object('kind', v_missing_kind,
          'state', CASE WHEN v_missing_kind = 'electricity' AND l.start_date < p_month
            AND l.elec_method IN ('submeter', 'by_reading', 'even') THEN 'deferred' ELSE 'not_applicable' END,
          'amountMinor', NULL, 'sourceId', NULL, 'periodStart', NULL, 'periodEnd', NULL,
          'reasonCode', CASE WHEN v_missing_kind = 'electricity' AND l.start_date < p_month
            AND l.elec_method IN ('submeter', 'by_reading', 'even') THEN 'bill_already_issued' END,
          'calculation', NULL);
      END IF;
    END LOOP;
    RETURN app.j32_plan_row(p_org, p_month, l.id, l.property_id, v_place, v_tenant, 'generated', NULL, v_existing.currency, v_start, v_pend,
      v_existing.source = 'move_in' OR l.start_date >= p_month, CASE WHEN v_end IS NOT NULL AND v_end <= v_month_end THEN v_end END, v_existing.due_date, v_parts, v_total, v_invoices, v_past_end, v_existing.bill_to_contact_id, CASE WHEN l.start_date >= p_month THEN l.start_date END, l.environment);
  END IF;
  IF v_reason IS NULL AND (v_stop OR v_occurrence OR v_any_dead) THEN v_reason := 'voided_month'; END IF;
  IF v_reason IS NULL AND v_unknown THEN v_reason := 'historical_period_unknown'; END IF;
  IF v_reason IS NULL AND EXISTS (SELECT 1 FROM public.invoices i JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
       WHERE i.org_id = p_org AND i.lease_id = p_lease AND il.charge_type = 'rent' AND i.status::text NOT IN ('void', 'written_off')
         AND (il.service_period && pg_catalog.daterange(p_month, v_month_end, '[]') OR (i.source = 'move_in' AND (il.service_period IS NULL OR pg_catalog.isempty(il.service_period)) AND l.start_date >= p_month))) THEN v_reason := 'coverage_conflict'; END IF;
  IF v_reason IS NULL AND pg_catalog.btrim(l.property_currency) <> pg_catalog.btrim(l.currency) THEN v_reason := 'currency_mismatch'; END IF;
  IF v_reason IS NULL AND l.rent_frequency::text <> 'monthly' THEN v_reason := 'unsupported_frequency'; END IF;
  IF v_reason IS NULL AND pg_catalog.btrim(l.currency) <> 'TWD' THEN v_reason := 'unsupported_currency'; END IF;
  IF v_reason IS NULL AND NOT EXISTS (SELECT 1 FROM public.currencies cc WHERE cc.code = l.currency AND cc.minor_unit = 2 AND cc.display_decimals = 0) THEN
    v_reason := 'invalid_currency_config';
  END IF;
  IF v_reason IS NULL AND l.rent_amount_minor = 0 THEN v_reason := 'zero_rent'; END IF;
  IF v_reason IS NULL AND l.rent_amount_minor % 100 <> 0 THEN v_reason := 'invalid_rent'; END IF;
  IF v_reason IS NULL AND l.start_date >= p_month AND l.first_period_basis IS NOT NULL AND NOT coalesce((
       pg_catalog.jsonb_typeof(l.first_period_basis) = 'object' AND l.first_period_basis ->> 'version' = 'monthly-30-v1'
       AND l.first_period_basis -> 'monthlyRentMinor' = pg_catalog.to_jsonb(l.rent_amount_minor)
       AND l.first_period_basis ->> 'currency' = pg_catalog.btrim(l.currency) AND l.first_period_basis ->> 'startDate' = l.start_date::text
       AND l.first_period_basis ->> 'rentFrequency' = 'monthly'
       AND l.first_period_basis -> 'prorateFirstPeriod' = pg_catalog.to_jsonb(l.prorate_first_period)), false) THEN v_reason := 'stale_basis'; END IF;
  v_max := extract(day FROM v_month_end)::integer;
  v_day := CASE WHEN l.due_day = 31 THEN v_max ELSE l.due_day END;
  v_due := CASE WHEN v_day BETWEEN 1 AND v_max THEN p_month + (v_day - 1) END;
  IF v_reason IS NULL AND v_due IS NULL THEN v_reason := 'due_day_unavailable'; END IF;
  IF v_reason IS NOT NULL THEN
    RETURN app.j32_plan_row(p_org, p_month, l.id, l.property_id, v_place, v_tenant, 'unsupported', v_reason, l.currency, v_start, v_pend,
      v_first, CASE WHEN v_end IS NOT NULL AND v_end <= v_month_end THEN v_end END, NULL, '[]'::jsonb, NULL, NULL, v_past_end, v_payer, CASE WHEN l.start_date >= p_month THEN l.start_date END, l.environment);
  END IF;

  -- Rent (Q1, Q2): a full calendar month is the contractual rent; a part month is rent ÷ 30 × days rounded once to the
  -- whole dollar. A first part month without proration keeps the contractual rent (existing first-period setting).
  IF v_start = p_month AND v_pend = v_month_end THEN v_rent := l.rent_amount_minor; v_rent_basis := 'full_month';
  ELSIF v_pend = v_month_end AND NOT l.prorate_first_period THEN v_rent := l.rent_amount_minor; v_rent_basis := 'first_period_full';
  ELSE v_rent := (pg_catalog.div(l.rent_amount_minor::numeric * v_days + 1500, 3000) * 100)::bigint; v_rent_basis := 'prorated';
  END IF;
  v_parts := pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('kind', 'rent', 'state', 'ready', 'amountMinor', v_rent::text, 'sourceId', l.id,
    'periodStart', v_start, 'periodEnd', v_pend, 'reasonCode', NULL,
    'calculation', pg_catalog.jsonb_build_object('basis', v_rent_basis, 'monthlyMinor', l.rent_amount_minor::text, 'days', v_days, 'denominator', 30)));
  v_total := v_rent;

  -- Electricity (Q3, Q4, Q7, Q14): every confirmed registration whose period ended before this month and that no bill
  -- line has consumed (whatever that bill's status: a voided month is never regenerated), at its registered amount.
  FOR e IN SELECT g.*, app.j32_registration_current(g) AS current_registration
      FROM app.j32_electricity_registrations g
     WHERE g.org_id = p_org AND g.lease_id = p_lease AND g.period_end < p_month
       AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = g.org_id AND il.allocation_line_id = g.allocation_line_id)
       AND NOT EXISTS (SELECT 1 FROM app.j32_electricity_withdrawals w WHERE w.org_id=g.org_id AND w.registration_id=g.id)
     ORDER BY g.period_start, g.id
  LOOP
    IF app.j32_allocation_deducted(e.org_id,e.allocation_line_id) THEN
      v_parts := v_parts || jsonb_build_object('kind','electricity','state','deducted_from_deposit','amountMinor',NULL,
       'sourceId',e.id,'periodStart',e.period_start,'periodEnd',e.period_end,'reasonCode','deducted_from_deposit','calculation',NULL);
      CONTINUE;
    END IF;
    IF NOT e.current_registration OR btrim(e.currency)<>btrim(l.currency) THEN
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'electricity', 'state', 'pending_confirmation', 'amountMinor', NULL, 'sourceId', e.id,
        'periodStart', e.period_start, 'periodEnd', e.period_end, 'reasonCode', 'electricity_changed', 'calculation', NULL);
    ELSE
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'electricity', 'state', 'ready', 'amountMinor', e.amount_minor::text, 'sourceId', e.id,
        'periodStart', e.period_start, 'periodEnd', e.period_end, 'reasonCode', NULL, 'calculation', e.calculation || pg_catalog.jsonb_build_object('allocationLineId', e.allocation_line_id, 'runId', e.run_id));
      v_total := v_total + e.amount_minor;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_parts) p WHERE p ->> 'kind' = 'electricity') THEN
    v_method := l.elec_method;
    IF EXISTS (SELECT 1 FROM public.meters m WHERE m.org_id = p_org AND m.unit_id = l.unit_id
        AND (m.room_id IS NULL OR m.room_id = l.target_room_id) AND m.utility = 'electricity' AND m.archived_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM public.meters m WHERE m.org_id = p_org AND m.unit_id = l.unit_id
        AND (m.room_id IS NULL OR m.room_id = l.target_room_id) AND m.utility = 'electricity' AND m.archived_at IS NULL AND m.payer = 'tenant')
    THEN v_method := NULL; END IF;
    v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'electricity',
      'state', CASE WHEN l.start_date >= p_month OR v_method IS NULL OR v_method NOT IN ('submeter', 'by_reading', 'even') THEN 'not_applicable' ELSE 'deferred' END,
      'amountMinor', NULL, 'sourceId', NULL, 'periodStart', NULL, 'periodEnd', NULL,
      'reasonCode', CASE WHEN l.start_date >= p_month THEN 'moved_in_this_month'
                         WHEN v_method IS NULL OR v_method NOT IN ('submeter', 'by_reading', 'even') THEN 'not_tenant_metered'
                         ELSE 'not_registered' END, 'calculation', NULL);
  END IF;

  -- Deposit (Q6): only on the lease's first bill, once, and never when money was already received for it.
  IF v_first AND l.deposit_amount_minor > 0 THEN
    SELECT * INTO v_receipt FROM app.b011_receipt_total(p_org, p_lease);
    SELECT pg_catalog.count(*)::integer INTO v_receipt_rows FROM app.deposit_receipts dr WHERE dr.org_id = p_org AND dr.lease_id = p_lease;
    IF EXISTS (SELECT 1 FROM app.deposit_receipt_heads h JOIN app.deposit_receipts dr
      ON (dr.org_id, dr.lease_id, dr.receipt_id, dr.id) = (h.org_id, h.lease_id, h.receipt_id, h.current_revision_id)
      WHERE h.org_id = p_org AND h.lease_id = p_lease AND dr.event_type = 'receipt'
        AND (pg_catalog.btrim(dr.currency) <> pg_catalog.btrim(l.currency) OR dr.minor_unit <> 2)) THEN
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'deposit', 'state', 'pending_confirmation', 'amountMinor', NULL,
        'sourceId', l.id, 'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', 'deposit_receipts_exist',
        'calculation', pg_catalog.jsonb_build_object('receiptRevision', v_receipt.revision));
    ELSIF v_receipt_rows = 0 THEN
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'deposit', 'state', 'ready', 'amountMinor', l.deposit_amount_minor::text, 'sourceId', l.id,
        'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', NULL,
        'calculation', pg_catalog.jsonb_build_object('agreedMinor', l.deposit_amount_minor::text,
          'months', CASE WHEN l.deposit_months IS NOT NULL AND l.deposit_months > 0 AND l.deposit_months = pg_catalog.trunc(l.deposit_months)
                              AND l.rent_amount_minor::numeric * l.deposit_months = l.deposit_amount_minor THEN l.deposit_months::integer END,
          'receiptRevision', v_receipt.revision));
      v_total := v_total + l.deposit_amount_minor;
    ELSE
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'deposit',
        'state', CASE WHEN v_receipt.amount >= l.deposit_amount_minor THEN 'not_applicable' ELSE 'pending_confirmation' END,
        'amountMinor', NULL, 'sourceId', l.id, 'periodStart', NULL, 'periodEnd', NULL,
        'reasonCode', CASE WHEN v_receipt.amount >= l.deposit_amount_minor THEN 'deposit_received' ELSE 'deposit_receipts_exist' END,
        'calculation', pg_catalog.jsonb_build_object('receiptRevision', v_receipt.revision));
    END IF;
  ELSIF NOT v_first AND l.deposit_amount_minor > 0
    AND EXISTS (SELECT 1 FROM public.invoices i JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
      WHERE i.org_id = p_org AND i.lease_id = p_lease AND il.charge_type IN ('rent', 'deposit') AND i.status::text IN ('void', 'written_off'))
    AND NOT EXISTS (SELECT 1 FROM public.invoices i JOIN public.invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
      WHERE i.org_id = p_org AND i.lease_id = p_lease AND il.charge_type IN ('rent', 'deposit') AND i.status::text NOT IN ('void', 'written_off'))
    AND NOT EXISTS (SELECT 1 FROM app.deposit_receipts dr WHERE dr.org_id = p_org AND dr.lease_id = p_lease) THEN
    -- Only terminal rent/deposit history and no receipt: flag the unresolved deposit even if a B-008 occurrence
    -- survives the void. Never charge it automatically.
    v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'deposit', 'state', 'pending_confirmation', 'amountMinor', NULL,
      'sourceId', l.id, 'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', 'first_bill_voided', 'calculation', NULL);
  ELSE
    v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'deposit', 'state', 'not_applicable', 'amountMinor', NULL, 'sourceId', NULL,
      'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', CASE WHEN v_first THEN 'no_deposit' ELSE 'not_first_bill' END, 'calculation', NULL);
  END IF;

  -- Other charges (Q5): a tenant add-on with a fixed, unarchived add-on rule in the lease currency, monthly or one time,
  -- for a full month. Anything else the planner cannot price is 待確認 (excluded from the total), never a guess.
  FOR c IN SELECT ch.*, f.purpose::text AS f_purpose, f.kind::text AS f_kind, f.currency AS f_currency, f.fixed_amount_minor,
             f.minimum_minor, f.maximum_minor, f.archived_at AS f_archived, f.name AS f_name
             FROM public.lease_charges ch LEFT JOIN public.fee_rules f ON f.org_id = ch.org_id AND f.id = ch.fee_rule_id
            WHERE ch.org_id = p_org AND ch.lease_id = p_lease AND ch.charge_type = 'add_on'
              AND ch.start_date <= v_pend AND (ch.end_date IS NULL OR ch.end_date >= v_start)
            ORDER BY ch.start_date, ch.id
  LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = p_org AND il.lease_charge_id = c.id
                           AND (c.frequency::text = 'one_time' OR il.service_period && pg_catalog.daterange(p_month, v_month_end, '[]')));
    IF NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = p_org AND il.lease_charge_id = c.id
        AND (il.service_period IS NULL OR pg_catalog.isempty(il.service_period)))
       AND c.frequency::text IN ('monthly', 'one_time') AND c.fee_rule_id IS NOT NULL AND c.meter_id IS NULL
       AND c.f_purpose = 'add_on' AND c.f_kind = 'fixed' AND c.f_archived IS NULL AND pg_catalog.btrim(c.f_currency) = pg_catalog.btrim(l.currency)
       AND c.fixed_amount_minor IS NOT NULL AND c.minimum_minor IS NULL AND c.maximum_minor IS NULL
       AND (c.frequency::text = 'one_time' OR (c.start_date <= v_start AND (c.end_date IS NULL OR c.end_date >= v_pend)
            AND v_start = p_month AND v_pend = v_month_end)) THEN
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'other', 'state', 'ready', 'amountMinor', c.fixed_amount_minor::text, 'sourceId', c.id,
        'periodStart', CASE WHEN c.frequency::text = 'monthly' THEN v_start END, 'periodEnd', CASE WHEN c.frequency::text = 'monthly' THEN v_pend END,
        'reasonCode', NULL, 'calculation', pg_catalog.jsonb_build_object('label', coalesce(nullif(pg_catalog.btrim(c.description), ''), c.f_name), 'frequency', c.frequency::text,
          'ruleId', c.fee_rule_id));
      v_total := v_total + c.fixed_amount_minor;
    ELSE
      v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'other', 'state', 'pending_confirmation', 'amountMinor', NULL, 'sourceId', c.id,
        'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', 'charge_unverified',
        'calculation', pg_catalog.jsonb_build_object('label', coalesce(nullif(pg_catalog.btrim(c.description), ''), c.f_name)));
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_parts) p WHERE p ->> 'kind' = 'other') THEN
    v_parts := v_parts || pg_catalog.jsonb_build_object('kind', 'other', 'state', 'not_applicable', 'amountMinor', NULL, 'sourceId', NULL,
      'periodStart', NULL, 'periodEnd', NULL, 'reasonCode', NULL, 'calculation', NULL);
  END IF;
  IF v_total > 9223372036854775807::numeric THEN
    RETURN app.j32_plan_row(p_org, p_month, l.id, l.property_id, v_place, v_tenant, 'unsupported', 'amount_out_of_range', l.currency, v_start, v_pend,
      v_first, CASE WHEN v_end IS NOT NULL AND v_end <= v_month_end THEN v_end END, NULL, '[]'::jsonb, NULL, NULL, v_past_end, v_payer,
      CASE WHEN l.start_date >= p_month THEN l.start_date END, l.environment);
  END IF;
  RETURN app.j32_plan_row(p_org, p_month, l.id, l.property_id, v_place, v_tenant, 'ready', NULL, l.currency, v_start, v_pend,
    v_first, CASE WHEN v_end IS NOT NULL AND v_end <= v_month_end THEN v_end END, v_due, v_parts, v_total, NULL, v_past_end, v_payer, CASE WHEN l.start_date >= p_month THEN l.start_date END, l.environment);
END $$;

CREATE OR REPLACE FUNCTION app.j32_full_bill_issue(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid,
  p_lease uuid, p_month date, p_digest text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor uuid; v_intent text; v_cmd record; v_occ record; v_tz text; v_today date; v_taipei date; v_plan jsonb;
  v_part jsonb; v_run uuid; v_invoice uuid := pg_catalog.gen_random_uuid(); v_tx uuid := pg_catalog.gen_random_uuid();
  v_number text; v_ym text; v_seq bigint; v_line_no integer := 0; v_line uuid; v_etx uuid; v_alloc uuid;
  v_rent bigint := 0; v_deposit bigint := 0; v_other bigint := 0; v_elec bigint := 0; v_amount bigint;
  v_total bigint; v_currency text; v_payer uuid; v_property uuid; v_occ_id uuid := pg_catalog.gen_random_uuid();
  v_rows integer; v_check record; v_runs uuid[] := '{}';
BEGIN
  v_actor := app.j32_issue_authority(p_org, p_live, p_env, p_session);
  IF NOT app.j32_issue_flags_on(p_org) THEN RETURN '{"status":"rejected_disabled"}'::jsonb; END IF;
  IF p_request IS NULL OR p_lease IS NULL OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' OR p_month IS NULL
     OR NOT pg_catalog.isfinite(p_month) OR extract(day FROM p_month) <> 1
     OR p_month < DATE '2000-01-01' OR p_month > DATE '2999-12-01' THEN
    RETURN '{"status":"rejected_invalid"}'::jsonb;
  END IF;
  v_intent := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('version', 'j32-issue-v1',
    'orgId', p_org, 'environment', p_env, 'leaseId', p_lease, 'month', p_month, 'digest', p_digest)::text, 'UTF8')), 'hex');

  -- Locks (see header). The utility-post keys are the touched runs of this lease's unconsumed registrations.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('j32:issue:request:' || p_org::text || ':' || v_actor::text || ':' || p_request::text, 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_org::text), pg_catalog.hashtext('monthly-rent:' || p_lease::text));
  FOR v_run IN SELECT DISTINCT g.run_id FROM app.j32_electricity_registrations g
                WHERE g.org_id = p_org AND g.lease_id = p_lease AND g.period_end < p_month
                  AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = g.org_id AND il.allocation_line_id = g.allocation_line_id)
                ORDER BY g.run_id LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('utility-post:' || v_run::text));
    v_runs := v_runs || v_run;
  END LOOP;
  PERFORM pg_advisory_xact_lock(hashtext('utility-deposit-unit:'||l.unit_id::text))
   FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease;
  -- A pause, role change or flag OFF while this request waited stops every later write (checked again after the
  -- last wait below).
  PERFORM app.j32_issue_authority(p_org, p_live, p_env, p_session);
  IF NOT app.j32_issue_flags_on(p_org) THEN RETURN '{"status":"rejected_disabled"}'::jsonb; END IF;

  SELECT c.intent_digest, c.result_kind, o.id AS occurrence_id, o.invoice_id, o.plan_digest, o.total_minor INTO v_cmd
    FROM app.j32_full_bill_commands c JOIN app.j32_full_bill_occurrences o ON o.org_id = c.org_id AND o.id = c.occurrence_id
   WHERE c.org_id = p_org AND c.actor_user_id = v_actor AND c.request_id = p_request;
  IF FOUND THEN
    IF v_cmd.intent_digest <> v_intent THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
    RETURN app.j32_issue_result(v_cmd.result_kind, v_cmd.occurrence_id, v_cmd.invoice_id, p_request, v_cmd.plan_digest, v_cmd.total_minor, true);
  END IF;
  SELECT o.* INTO v_occ FROM app.j32_full_bill_occurrences o WHERE o.org_id = p_org AND o.lease_id = p_lease AND o.month_start = p_month;
  IF FOUND THEN
    INSERT INTO app.j32_full_bill_commands(org_id, actor_user_id, request_id, intent_digest, occurrence_id, result_kind)
      VALUES (p_org, v_actor, p_request, v_intent, v_occ.id, 'already_issued');
    RETURN app.j32_issue_result('already_issued', v_occ.id, v_occ.invoice_id, p_request, v_occ.plan_digest, v_occ.total_minor, false);
  END IF;

  -- Every remaining wait happens before the plan is read. The electricity source rows of this lease's unconsumed
  -- registrations are row-locked under their run locks (the order utility posting uses), then the firm's one monthly
  -- invoice series lock that move-in, B-008 and utility invoices share. Only after the last wait: authority, flags,
  -- the org's today and the plan, so a stop, void, rent edit or another writer's bill committed while this request
  -- waited is seen by the planner and the digest check.
  PERFORM 1 FROM public.utility_allocation_lines al
    JOIN app.j32_electricity_registrations g ON g.org_id = al.org_id AND g.allocation_line_id = al.id
   WHERE g.org_id = p_org AND g.lease_id = p_lease AND g.period_end < p_month
     AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = g.org_id AND il.allocation_line_id = g.allocation_line_id)
   ORDER BY al.id FOR UPDATE OF al;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('invoice-seq'), pg_catalog.hashtext(p_org::text));
  PERFORM app.j32_issue_authority(p_org, p_live, p_env, p_session);
  IF NOT app.j32_issue_flags_on(p_org) THEN RETURN '{"status":"rejected_disabled"}'::jsonb; END IF;

  SELECT o.timezone INTO v_tz FROM public.organizations o WHERE o.id = p_org;
  IF v_tz IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = v_tz) THEN RETURN '{"status":"unsupported"}'::jsonb; END IF;
  v_today := (pg_catalog.clock_timestamp() AT TIME ZONE v_tz)::date;
  v_plan := app.j32_full_bill_plan(p_org, p_lease, p_month, v_today);
  IF v_plan IS NULL OR v_plan ->> 'environment' IS DISTINCT FROM p_env THEN RETURN '{"status":"unsupported"}'::jsonb; END IF;
  -- Another writer (move-in, the rent-only pilot) already carries this month: nothing new, no receipt of ours.
  IF v_plan ->> 'state' = 'generated' THEN RETURN '{"status":"already_issued"}'::jsonb; END IF;
  IF v_plan ->> 'state' <> 'ready' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unsupported', 'reason', v_plan ->> 'reason');
  END IF;
  IF v_plan ->> 'digest' IS DISTINCT FROM p_digest THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;

  v_currency := v_plan ->> 'currency';
  v_payer := (v_plan ->> 'payerId')::uuid;
  v_property := (v_plan ->> 'propertyId')::uuid;
  v_total := (v_plan ->> 'totalMinor')::bigint;
  IF v_payer IS NULL OR v_property IS NULL OR v_total IS NULL OR v_total <= 0 OR v_plan ->> 'dueDate' IS NULL THEN
    RETURN '{"status":"unsupported"}'::jsonb;
  END IF;

  -- Each ready electricity source is one of the rows locked above, still unconsumed and unposted.
  FOR v_part IN SELECT p FROM pg_catalog.jsonb_array_elements(v_plan -> 'parts') p WHERE p ->> 'kind' = 'electricity' AND p ->> 'state' = 'ready' LOOP
    v_alloc := (v_part -> 'calculation' ->> 'allocationLineId')::uuid;
    -- Only a run this request locked: a registration a confirm added after the run locks were taken is billed next time.
    IF NOT coalesce((v_part -> 'calculation' ->> 'runId')::uuid = ANY(v_runs), false) THEN
      RETURN '{"status":"rejected_conflict"}'::jsonb;
    END IF;
    PERFORM 1 FROM public.utility_allocation_lines al
      JOIN app.j32_electricity_registrations g ON g.org_id = al.org_id AND g.allocation_line_id = al.id
     WHERE al.org_id = p_org AND al.id = v_alloc AND g.lease_id = p_lease AND g.period_end < p_month
       AND al.posted_invoice_id IS NULL AND al.posted_invoice_line_id IS NULL AND al.posted_ledger_transaction_id IS NULL
       AND al.posted_amount_minor IS NULL
       AND NOT app.j32_allocation_deducted(g.org_id,g.allocation_line_id)
       AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.allocation_line_id = al.id);
    IF NOT FOUND THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
  END LOOP;

  v_taipei := (pg_catalog.clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  v_ym := pg_catalog.to_char(v_taipei, 'YYYYMM');
  SELECT coalesce(pg_catalog.max((pg_catalog.regexp_match(i.invoice_number, '^INV-' || v_ym || '-([0-9]+)$'))[1]::bigint), 0) + 1
    INTO v_seq FROM public.invoices i WHERE i.org_id = p_org AND i.invoice_number LIKE 'INV-' || v_ym || '-%';
  IF v_seq > 1000000 THEN RAISE EXCEPTION 'invoice series exhausted' USING ERRCODE = 'P0001'; END IF;
  v_number := 'INV-' || v_ym || '-' || CASE WHEN pg_catalog.length(v_seq::text) >= 4 THEN v_seq::text ELSE pg_catalog.lpad(v_seq::text, 4, '0') END;

  INSERT INTO public.invoices (id, org_id, property_id, lease_id, bill_to_contact_id, invoice_number, currency, issue_date,
      due_date, period_start, period_end, total_minor, status, source, created_by, einvoice_status)
    VALUES (v_invoice, p_org, v_property, p_lease, v_payer, v_number, v_currency, v_today, (v_plan ->> 'dueDate')::date,
      (v_plan ->> 'periodStart')::date, (v_plan ->> 'periodEnd')::date, 0, 'open', 'recurring', v_actor, 'not_applicable');

  FOR v_part IN SELECT p FROM pg_catalog.jsonb_array_elements(v_plan -> 'parts') WITH ORDINALITY AS t(p, n)
                 WHERE p ->> 'state' = 'ready' ORDER BY CASE p ->> 'kind' WHEN 'rent' THEN 1 WHEN 'electricity' THEN 2 WHEN 'deposit' THEN 3 ELSE 4 END, n LOOP
    v_amount := (v_part ->> 'amountMinor')::bigint;
    IF v_amount IS NULL OR v_amount < 0 THEN RAISE EXCEPTION 'j32 ready part without amount' USING ERRCODE = 'P0001'; END IF;
    IF (v_part ->> 'periodStart' IS NULL) <> (v_part ->> 'periodEnd' IS NULL)
       OR (v_part ->> 'kind' IN ('rent', 'electricity') AND v_part ->> 'periodStart' IS NULL) THEN
      RAISE EXCEPTION 'j32 ready part with a half-open period' USING ERRCODE = 'P0001';
    END IF;
    v_line_no := v_line_no + 1;
    v_line := pg_catalog.gen_random_uuid();
    IF v_part ->> 'kind' = 'rent' THEN
      v_rent := v_rent + v_amount;
      INSERT INTO public.invoice_lines (id, org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor, service_period)
        VALUES (v_line, p_org, v_invoice, v_line_no, 'rent', 'rent', 1, v_amount, v_amount,
          pg_catalog.daterange((v_part ->> 'periodStart')::date, (v_part ->> 'periodEnd')::date + 1, '[)'));
    ELSIF v_part ->> 'kind' = 'electricity' THEN
      v_elec := v_elec + v_amount;
      v_alloc := (v_part -> 'calculation' ->> 'allocationLineId')::uuid;
      v_etx := pg_catalog.gen_random_uuid();
      INSERT INTO public.invoice_lines (id, org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor,
          allocation_line_id, service_period)
        VALUES (v_line, p_org, v_invoice, v_line_no, 'utility', '電費', 1, v_amount, v_amount, v_alloc,
          pg_catalog.daterange((v_part ->> 'periodStart')::date, (v_part ->> 'periodEnd')::date + 1, '[)'));
      IF v_amount > 0 THEN
        INSERT INTO public.ledger_transactions (id, org_id, property_id, lease_id, kind, currency, effective_date, description, source_table, source_id, created_by)
          VALUES (v_etx, p_org, v_property, p_lease, 'invoice', v_currency, v_today, '電費', 'utility_allocation_lines', v_alloc, v_actor);
        INSERT INTO public.ledger_entries (org_id, transaction_id, account, amount_minor, currency, contact_id, property_id, lease_id, invoice_id, memo)
          VALUES (p_org, v_etx, 'tenant_receivable', v_amount, v_currency, v_payer, v_property, p_lease, v_invoice, '電費'),
                 (p_org, v_etx, 'other_income', -v_amount, v_currency, v_payer, v_property, p_lease, v_invoice, '電費');
        UPDATE public.utility_allocation_lines al SET posted_invoice_id = v_invoice, posted_invoice_line_id = v_line,
            posted_ledger_transaction_id = v_etx, posted_amount_minor = v_amount, posted_description = '電費'
          WHERE al.org_id = p_org AND al.id = v_alloc AND al.posted_invoice_id IS NULL;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows <> 1 THEN RAISE EXCEPTION 'j32 electricity source changed' USING ERRCODE = '40001'; END IF;
      END IF;
      -- A zero line keeps its posting pointers empty, as utility posting leaves a settled zero line; the bill line's
      -- allocation_line_id alone marks it used.
    ELSIF v_part ->> 'kind' = 'deposit' THEN
      v_deposit := v_deposit + v_amount;
      INSERT INTO public.invoice_lines (id, org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor)
        VALUES (v_line, p_org, v_invoice, v_line_no, 'deposit', 'deposit', 1, v_amount, v_amount);
    ELSIF v_part ->> 'kind' = 'other' THEN
      v_other := v_other + v_amount;
      INSERT INTO public.invoice_lines (id, org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor,
          lease_charge_id, service_period)
        VALUES (v_line, p_org, v_invoice, v_line_no, 'add_on', coalesce(nullif(pg_catalog.btrim(v_part -> 'calculation' ->> 'label'), ''), 'add_on'),
          1, v_amount, v_amount, (v_part ->> 'sourceId')::uuid,
          CASE WHEN v_part ->> 'periodStart' IS NOT NULL THEN pg_catalog.daterange((v_part ->> 'periodStart')::date, (v_part ->> 'periodEnd')::date + 1, '[)') END);
    ELSE
      RAISE EXCEPTION 'j32 unknown part kind' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;

  -- The invoice's own transaction: rent, deposit and fixed other charges (rent is always > 0: zero rent is refused).
  INSERT INTO public.ledger_transactions (id, org_id, property_id, lease_id, kind, currency, effective_date, description, source_table, source_id, created_by)
    VALUES (v_tx, p_org, v_property, p_lease, 'invoice', v_currency, v_today, v_number, 'invoices', v_invoice, v_actor);
  INSERT INTO public.ledger_entries (org_id, transaction_id, account, amount_minor, currency, contact_id, property_id, lease_id, invoice_id, memo)
    SELECT p_org, v_tx, x.account, x.amount, v_currency, v_payer, v_property, p_lease, v_invoice, x.memo
      FROM (VALUES ('tenant_receivable'::public.ledger_account, v_rent + v_deposit + v_other, 'invoice'),
                   ('rental_income'::public.ledger_account, -v_rent, 'rent'),
                   ('deposits_held'::public.ledger_account, -v_deposit, 'deposit'),
                   ('other_income'::public.ledger_account, -v_other, 'add_on')) AS x(account, amount, memo)
     WHERE x.amount <> 0;
  UPDATE public.invoices SET ledger_transaction_id = v_tx WHERE org_id = p_org AND id = v_invoice;

  -- What was written is exactly what was shown.
  SELECT i.total_minor,
         (SELECT coalesce(pg_catalog.sum(e.amount_minor), 0) FROM public.ledger_entries e WHERE e.org_id = p_org AND e.invoice_id = v_invoice) AS net,
         (SELECT coalesce(pg_catalog.sum(e.amount_minor), 0) FROM public.ledger_entries e WHERE e.org_id = p_org AND e.invoice_id = v_invoice
            AND e.account = 'tenant_receivable') AS receivable
    INTO v_check FROM public.invoices i WHERE i.org_id = p_org AND i.id = v_invoice;
  IF v_rent <= 0 OR v_check.total_minor <> v_total OR v_rent + v_elec + v_deposit + v_other <> v_total
     OR v_check.net <> 0 OR v_check.receivable <> v_total THEN
    RAISE EXCEPTION 'j32 issued bill differs from its plan' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO app.j32_full_bill_occurrences(id, org_id, lease_id, month_start, invoice_id, ledger_transaction_id, plan_digest,
      total_minor, currency, issuer_user_id, snapshot)
    VALUES (v_occ_id, p_org, p_lease, p_month, v_invoice, v_tx, p_digest, v_total, v_currency, v_actor,
      pg_catalog.jsonb_build_object('version', 'j32-issue-v1', 'invoiceNumber', v_number, 'plan', v_plan - 'tenant' - 'place'));
  INSERT INTO app.j32_full_bill_commands(org_id, actor_user_id, request_id, intent_digest, occurrence_id, result_kind)
    VALUES (p_org, v_actor, p_request, v_intent, v_occ_id, 'created');
  RETURN app.j32_issue_result('created', v_occ_id, v_invoice, p_request, p_digest, v_total, false);
END $$;

CREATE OR REPLACE FUNCTION app.j32_preflight_org(p_org uuid,old_full boolean,new_full boolean,old_dep boolean,new_dep boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF old_full IS NOT DISTINCT FROM new_full AND old_dep IS NOT DISTINCT FROM new_dep THEN RETURN; END IF;
 IF new_full AND NOT old_full THEN
  IF NOT new_dep THEN RAISE EXCEPTION 'j32_preflight_deposit_required' USING ERRCODE='J3211'; END IF;
  IF EXISTS(SELECT 1 FROM public.leases l LEFT JOIN LATERAL app.b135_resolve_custodian(p_org,l.property_id,clock_timestamp()) r ON true
   WHERE l.org_id=p_org AND l.status='active' AND r.custodian IS NULL) THEN
   RAISE EXCEPTION 'j32_preflight_custodian_missing' USING ERRCODE='J3212';
  END IF;
  IF app.j32_mgt170_ready() IS DISTINCT FROM true THEN RAISE EXCEPTION 'j32_preflight_mgt170_not_ready' USING ERRCODE='J3213'; END IF;
  IF app.j32_bill_audit_ready() IS DISTINCT FROM true THEN RAISE EXCEPTION 'j32_preflight_bill_audit_not_ready' USING ERRCODE='J3217'; END IF;
 END IF;
 IF old_full AND NOT new_full AND EXISTS(
  SELECT 1 FROM app.j32_electricity_registrations g WHERE g.org_id=p_org
   AND NOT EXISTS(SELECT 1 FROM public.invoice_lines il WHERE il.org_id=p_org AND il.allocation_line_id=g.allocation_line_id)
   AND NOT app.j32_allocation_deducted(g.org_id,g.allocation_line_id)
   AND NOT EXISTS(SELECT 1 FROM app.j32_electricity_withdrawals w WHERE w.org_id=p_org AND w.registration_id=g.id)
 ) THEN RAISE EXCEPTION 'j32_preflight_unbilled_electricity' USING ERRCODE='J3214'; END IF;
 IF old_dep AND NOT new_dep AND new_full THEN RAISE EXCEPTION 'j32_preflight_full_bill_on' USING ERRCODE='J3215'; END IF;
END $$;

CREATE OR REPLACE FUNCTION app.j32_electricity_withdraw(p_registration uuid, p_reason text, p_actor uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE g app.j32_electricity_registrations%ROWTYPE;
BEGIN
  SELECT * INTO STRICT g FROM app.j32_electricity_registrations r WHERE r.id = p_registration FOR UPDATE;
  IF app.j32_allocation_deducted(g.org_id,g.allocation_line_id) THEN
    RAISE EXCEPTION 'errors.utilityState' USING ERRCODE='P0001';
  END IF;
  INSERT INTO app.j32_electricity_withdrawals(org_id, registration_id, lease_id, run_id, allocation_line_id, registration, reason, withdrawn_by)
    VALUES (g.org_id, g.id, g.lease_id, g.run_id, g.allocation_line_id, pg_catalog.to_jsonb(g), p_reason, p_actor);
  DELETE FROM app.j32_electricity_registrations r WHERE r.id = g.id;
END $$;

CREATE OR REPLACE FUNCTION app.j32_electricity_sync(p_org uuid, p_live uuid, p_env text, p_session uuid, p_run uuid, p_mode text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor uuid; v_role text; v_run record; l record; g app.j32_electricity_registrations%ROWTYPE;
  v_registered integer := 0; v_withdrawn integer := 0; v_kept integer := 0; v_billed bigint; v_calc jsonb; v_frozen jsonb;
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('confirm', 'release', 'void', 'check') OR p_run IS NULL THEN
    RAISE EXCEPTION 'errors.invalid' USING ERRCODE = '22023';
  END IF;
  PERFORM app.b011_scope(p_org, p_live, p_env);
  SELECT s.user_id INTO v_actor FROM public.auth_sessions s WHERE s.id = p_session;
  IF v_actor IS NULL OR v_actor IS DISTINCT FROM auth.uid() OR app.b056_member_paused(p_org, v_actor) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  v_role := app.b011_recheck(p_live, p_session, v_actor);
  IF v_role IS NULL OR v_role NOT IN ('admin', 'manager') OR NOT coalesce('leases.edit' = ANY(app.b017_effective(p_live, v_actor)), false) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('utility-post:' || p_run::text));
  SELECT r.id, r.status::text AS status, r.period_start, r.period_end, pg_catalog.btrim(r.currency) AS currency,
         r.rate_minor_per_unit AS rate
    INTO v_run FROM public.utility_allocation_runs r WHERE r.org_id = p_org AND r.id = p_run FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'errors.notFound' USING ERRCODE = 'P0002'; END IF;
  -- Serialize the settled-status decision through posting with deductions on other runs of this unit.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('utility-deposit-unit:'||r.unit_id::text))
    FROM public.utility_allocation_runs r WHERE r.org_id=p_org AND r.id=p_run;
  -- A voided run is never registered or released again (its void already withdrew what was unbilled).
  IF v_run.status = 'void' AND p_mode <> 'void' THEN RAISE EXCEPTION 'errors.utilityState' USING ERRCODE = 'P0001'; END IF;

  IF p_mode = 'check' OR (p_mode = 'confirm' AND NOT app.j32_flag_on(p_org, 'full_bill_v1')) THEN
    -- check: a correction has just rewritten the lines (after its release); a billed registration whose line no longer
    -- matches refuses the correction there, so the run is never left pending_repost with billed money changed (Q13).
    -- Flag OFF (or turned OFF again): today's posting, for every line not registered while ON. Per registration of this run:
    -- * unbilled: withdrawn ('released'), so today's posting bills the line once and a later void works as today;
    -- * billed by a complete bill: stays under the complete-bill rule (Q13). The line must still be the same tenant's
    --   billable 電費 at the billed amount, else errors.utilityState; it is returned as frozen and the legacy loop leaves it
    --   alone (its posted description differs from the complete bill's 「電費」, so it would reverse and repost it).
    v_frozen := '[]'::jsonb;
    FOR l IN
      SELECT rg.id AS reg_id, rg.lease_id AS reg_lease, rg.amount_minor AS reg_amount, al.id, al.lease_id, al.amount_minor, al.bearer::text AS bearer,
             m.utility::text AS utility, coalesce(room.electricity_method, u.electricity_method)::text AS method
        FROM app.j32_electricity_registrations rg
        JOIN public.utility_allocation_lines al ON al.org_id = rg.org_id AND al.id = rg.allocation_line_id
        JOIN public.utility_allocation_runs r ON r.org_id = al.org_id AND r.id = al.run_id
        JOIN public.meters m ON m.org_id = r.org_id AND m.id = r.meter_id
        JOIN public.units u ON u.org_id = m.org_id AND u.id = m.unit_id
        LEFT JOIN public.rooms room ON room.org_id = al.org_id AND room.id = al.room_id
       WHERE rg.org_id = p_org AND rg.run_id = p_run
       ORDER BY al.id
         FOR UPDATE OF rg, al
    LOOP
      SELECT pg_catalog.sum(bl.amount_minor) INTO v_billed FROM public.invoice_lines bl WHERE bl.org_id = p_org AND bl.allocation_line_id = l.id;
      IF app.j32_allocation_deducted(p_org,l.id) THEN v_billed:=l.reg_amount; END IF;
      IF v_billed IS NULL THEN
        IF p_mode = 'check' THEN CONTINUE; END IF;
        PERFORM app.j32_electricity_withdraw(l.reg_id, 'released', v_actor);
        v_withdrawn := v_withdrawn + 1;
        CONTINUE;
      END IF;
      IF l.lease_id IS DISTINCT FROM l.reg_lease OR v_billed IS DISTINCT FROM
         (CASE WHEN l.lease_id IS NOT NULL AND l.bearer = 'tenant' AND l.utility = 'electricity'
                    AND l.method IN ('submeter', 'by_reading', 'even') THEN l.amount_minor ELSE 0 END) THEN
        RAISE EXCEPTION 'errors.utilityState' USING ERRCODE = 'P0001';
      END IF;
      v_frozen := v_frozen || pg_catalog.jsonb_build_array(l.id::text);
    END LOOP;
    FOR l IN SELECT al.id FROM public.utility_allocation_lines al
     WHERE al.org_id=p_org AND al.run_id=p_run AND app.j32_allocation_deducted(p_org,al.id)
    LOOP
     IF NOT v_frozen @> jsonb_build_array(l.id::text) THEN v_frozen:=v_frozen||jsonb_build_array(l.id::text); END IF;
    END LOOP;
    RETURN pg_catalog.jsonb_build_object('status', CASE p_mode WHEN 'check' THEN 'check' ELSE 'off' END, 'frozen', v_frozen,
      'withdrawn', v_withdrawn);
  END IF;

  IF p_mode IN ('release', 'void') THEN
    FOR g IN SELECT r.* FROM app.j32_electricity_registrations r WHERE r.org_id = p_org AND r.run_id = p_run ORDER BY r.id FOR UPDATE LOOP
      IF app.j32_allocation_deducted(p_org,g.allocation_line_id) OR EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = p_org AND il.allocation_line_id = g.allocation_line_id) THEN
        -- Billed money stays; a void would need a credit (outside this release). A correction may proceed: its confirm
        -- refuses any change to billed money.
        IF p_mode = 'void' THEN RAISE EXCEPTION 'errors.utilityState' USING ERRCODE = 'P0001'; END IF;
        v_kept := v_kept + 1;
      ELSE
        PERFORM app.j32_electricity_withdraw(g.id, CASE p_mode WHEN 'void' THEN 'run_void' ELSE 'released' END, v_actor);
        v_withdrawn := v_withdrawn + 1;
      END IF;
    END LOOP;
    RETURN pg_catalog.jsonb_build_object('status', p_mode, 'withdrawn', v_withdrawn, 'kept', v_kept);
  END IF;

  -- confirm, flag ON. Each line of the run, in id order, locked.
  FOR l IN
    SELECT al.id, al.lease_id, al.amount_minor, al.bearer::text AS bearer, al.allocated_usage, al.posted_amount_minor,
           (al.posted_invoice_id IS NOT NULL OR al.posted_ledger_transaction_id IS NOT NULL) AS legacy,
           m.utility::text AS utility, coalesce(room.electricity_method, u.electricity_method)::text AS method
      FROM public.utility_allocation_lines al
      JOIN public.utility_allocation_runs r ON r.org_id = al.org_id AND r.id = al.run_id
      JOIN public.meters m ON m.org_id = r.org_id AND m.id = r.meter_id
      JOIN public.units u ON u.org_id = m.org_id AND u.id = m.unit_id
      LEFT JOIN public.rooms room ON room.org_id = al.org_id AND room.id = al.room_id
     WHERE al.org_id = p_org AND al.run_id = p_run
     ORDER BY al.id
       FOR UPDATE OF al
  LOOP
    SELECT r.* INTO g FROM app.j32_electricity_registrations r WHERE r.org_id = p_org AND r.allocation_line_id = l.id FOR UPDATE;
    -- Already billed (a complete-bill line, or a legacy utility posting): unchanged is fine; a change is refused.
    SELECT pg_catalog.sum(il.amount_minor) INTO v_billed FROM public.invoice_lines il WHERE il.org_id = p_org AND il.allocation_line_id = l.id;
    -- A successor allocation still needs its own registration so a later settlement correction can release it.
    IF g.id IS NOT NULL AND app.j32_allocation_deducted(p_org,l.id) THEN v_billed:=coalesce(g.amount_minor,l.amount_minor); END IF;
    IF v_billed IS NOT NULL OR l.legacy THEN
      -- The billed registration must still be this line's tenant (a correction may move a line to another lease).
      IF (g.id IS NOT NULL AND g.lease_id IS DISTINCT FROM l.lease_id) OR coalesce(v_billed, l.posted_amount_minor) IS DISTINCT FROM
         (CASE WHEN l.lease_id IS NOT NULL AND l.bearer = 'tenant' AND l.utility = 'electricity'
                    AND l.method IN ('submeter', 'by_reading', 'even') THEN l.amount_minor ELSE 0 END) THEN
        RAISE EXCEPTION 'errors.utilityState' USING ERRCODE = 'P0001';
      END IF;
      v_kept := v_kept + 1;
      CONTINUE;
    END IF;
    -- Unbilled. Billable: a tenant-borne electricity line with a postable method and an amount above zero (a zero line
    -- is not posted today either).
    IF l.lease_id IS NULL OR l.bearer <> 'tenant' OR l.utility <> 'electricity'
       OR l.method IS NULL OR l.method NOT IN ('submeter', 'by_reading', 'even') OR l.amount_minor <= 0 THEN
      IF g.id IS NOT NULL THEN
        PERFORM app.j32_electricity_withdraw(g.id, 'not_billable', v_actor);
        v_withdrawn := v_withdrawn + 1;
      END IF;
      CONTINUE;
    END IF;
    IF g.id IS NOT NULL AND g.lease_id = l.lease_id AND g.amount_minor = l.amount_minor AND g.period_start = v_run.period_start
       AND g.period_end = v_run.period_end AND pg_catalog.btrim(g.currency) = v_run.currency THEN
      v_kept := v_kept + 1;
      CONTINUE;
    END IF;
    IF g.id IS NOT NULL THEN
      PERFORM app.j32_electricity_withdraw(g.id, 'corrected', v_actor);
      v_withdrawn := v_withdrawn + 1;
    END IF;
    v_calc := pg_catalog.jsonb_build_object('kwh', pg_catalog.trim_scale(l.allocated_usage)::text, 'method', l.method,
      'shared', l.method = 'even');
    IF v_run.rate IS NOT NULL AND v_run.rate = pg_catalog.trunc(v_run.rate) THEN
      v_calc := v_calc || pg_catalog.jsonb_build_object('unitPriceMinor', pg_catalog.trunc(v_run.rate)::bigint::text);
    END IF;
    INSERT INTO app.j32_electricity_registrations(org_id, lease_id, run_id, allocation_line_id, period_start, period_end,
        amount_minor, currency, calculation, registered_by)
      VALUES (p_org, l.lease_id, p_run, l.id, v_run.period_start, v_run.period_end, l.amount_minor, v_run.currency, v_calc, v_actor);
    v_registered := v_registered + 1;
  END LOOP;
  RETURN pg_catalog.jsonb_build_object('status', 'registered', 'registered', v_registered, 'withdrawn', v_withdrawn, 'kept', v_kept);
END $$;

CREATE FUNCTION app.j32_deducted_invoice_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE run_id uuid; target_unit uuid;
BEGIN
 IF NEW.allocation_line_id IS NULL THEN RETURN NEW; END IF;
 SELECT al.run_id,l.unit_id INTO run_id,target_unit FROM public.utility_allocation_lines al
 LEFT JOIN public.leases l ON l.org_id=al.org_id AND l.id=al.lease_id
 WHERE al.org_id=NEW.org_id AND al.id=NEW.allocation_line_id;
 IF run_id IS NOT NULL THEN
  PERFORM pg_advisory_xact_lock(hashtext('utility-post:'||run_id::text));
  IF target_unit IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtext('utility-deposit-unit:'||target_unit::text)); END IF;
  IF app.j32_allocation_deducted(NEW.org_id,NEW.allocation_line_id) THEN
   RAISE EXCEPTION 'electricity already deducted from deposit' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.j32_deducted_invoice_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER j32_deducted_invoice_guard BEFORE INSERT OR UPDATE OF org_id,allocation_line_id ON public.invoice_lines
 FOR EACH ROW EXECUTE FUNCTION app.j32_deducted_invoice_guard();


CREATE OR REPLACE FUNCTION app.j32_mgt170_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ SELECT true $$;

REVOKE ALL ON FUNCTION app.j32_mgt170_ready() FROM PUBLIC,anon,authenticated,service_role;

-- Replaced functions retain grants on CREATE OR REPLACE; restate the narrow ACLs explicitly.
REVOKE ALL ON FUNCTION app.b011_lines_json(uuid,integer,boolean), app.b011_portal_evidence_lines(jsonb),
 app.j32_full_bill_plan(uuid,uuid,date,date), app.j32_preflight_org(uuid,boolean,boolean,boolean,boolean),
 app.j32_electricity_withdraw(uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION app.b011_view(uuid,uuid,text,uuid,text,uuid),
 app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint),
 app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,integer,bigint),
 app.j32_full_bill_issue(uuid,uuid,text,uuid,uuid,uuid,date,text),
 app.j32_electricity_sync(uuid,uuid,text,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b011_view(uuid,uuid,text,uuid,text,uuid),
 app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint),
 app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,integer,bigint),
 app.j32_full_bill_issue(uuid,uuid,text,uuid,uuid,uuid,date,text),
 app.j32_electricity_sync(uuid,uuid,text,uuid,uuid,text) TO service_role;
