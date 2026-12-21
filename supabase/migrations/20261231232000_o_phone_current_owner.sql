-- O_PHONE_CURRENT_OWNER: keep the invoker view and its currency::character(3) cast intact.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE OR REPLACE FUNCTION app.owner_lease_tenants()
RETURNS TABLE (
  lease_id uuid,
  org_id uuid,
  property_id uuid,
  property_name text,
  unit_label text,
  room_label text,
  lease_status lease_status,
  start_date date,
  end_date date,
  currency char(3),
  rent_amount_minor bigint,
  deposit_amount_minor bigint,
  due_day smallint,
  tenant_contact_id uuid,
  tenant_name text,
  tenant_role lease_party_role,
  tenant_phone text,
  phone_visible boolean,
  open_balance_minor numeric,
  overdue_invoices bigint,
  latest_invoice_status invoice_status
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  -- B-092 dates ownership on the organization's calendar, with an exclusive end.
  -- Members take only the legacy branch below, even if they also own the property.
  WITH owner_contacts AS (
    SELECT oc.id, oc.org_id, (clock_timestamp() AT TIME ZONE o.timezone)::date AS org_today
    FROM contacts oc
    JOIN organizations o ON o.id = oc.org_id
    WHERE oc.user_id = auth.uid() AND oc.is_owner AND oc.archived_at IS NULL
      AND NOT app.is_member(oc.org_id)
  ), property_access AS (
    SELECT po.org_id, po.property_id, bool_or(po.can_view_tenant_phone) AS phone_visible
    FROM owner_contacts oc
    JOIN property_owners po ON po.org_id = oc.org_id AND po.owner_contact_id = oc.id
    WHERE po.effective_from <= oc.org_today
      AND (po.effective_to IS NULL OR po.effective_to > oc.org_today)
    GROUP BY po.org_id, po.property_id

    UNION ALL

    -- Preserve the member inner join: at least one linked contact with an unexpired
    -- row on database current_date, regardless of start date or archive status.
    -- Membership alone grants the phone for every such property.
    SELECT DISTINCT po.org_id, po.property_id, true
    FROM property_owners po
    JOIN contacts oc ON oc.id = po.owner_contact_id AND oc.org_id = po.org_id
    WHERE app.is_member(po.org_id)
      AND (po.effective_to IS NULL OR po.effective_to > current_date)
  )
  SELECT l.id               AS lease_id,
         l.org_id,
         l.property_id,
         pr.name            AS property_name,
         u.label            AS unit_label,
         r.label            AS room_label,
         l.status           AS lease_status,
         l.start_date, l.end_date, l.currency, l.rent_amount_minor, l.deposit_amount_minor, l.due_day,
         c.id               AS tenant_contact_id,
         c.display_name     AS tenant_name,
         lp.role            AS tenant_role,
         CASE WHEN pa.phone_visible THEN c.phone_e164 END AS tenant_phone,
         pa.phone_visible,
         (SELECT coalesce(sum(i.balance_minor), 0) FROM invoices i
           WHERE i.lease_id = l.id AND i.status IN ('open','partially_paid'))                         AS open_balance_minor,
         (SELECT count(*) FROM invoices i
           WHERE i.lease_id = l.id AND i.status IN ('open','partially_paid') AND i.due_date < current_date) AS overdue_invoices,
         (SELECT i.status FROM invoices i WHERE i.lease_id = l.id AND i.status <> 'draft'
           ORDER BY i.due_date DESC LIMIT 1)                                                           AS latest_invoice_status
  FROM leases l
  JOIN properties pr      ON pr.id = l.property_id AND pr.org_id = l.org_id
  JOIN property_access pa ON pa.property_id = pr.id AND pa.org_id = pr.org_id
  JOIN units u            ON u.id = l.unit_id
  LEFT JOIN rooms r       ON r.id = l.target_room_id
  JOIN lease_parties lp   ON lp.lease_id = l.id
  JOIN contacts c         ON c.id = lp.contact_id
  WHERE l.status <> 'draft';
$$;

REVOKE ALL ON FUNCTION app.owner_lease_tenants() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION app.owner_lease_tenants() TO authenticated, service_role;
COMMIT;
