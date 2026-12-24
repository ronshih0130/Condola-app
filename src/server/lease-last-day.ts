/**
 * MGT-202-AC5b: the last day on which lease `l` keeps its room or unit while it is active or waiting for signatures: the recorded move-out day
 * when it comes before the end date, never before the start. NULL: no end. The same words as the two rules on public.leases
 * (leases_target_unit_id_days_excl, leases_target_room_id_days_excl) and fn_lease_target_guard. A move-out day after the end date takes the
 * days up to it as well; app.mgt202_space_guard keeps those.
 */
export const leaseLastDaySql = (l: string) =>
  `CASE WHEN ${l}.moved_out_on IS NULL THEN ${l}.end_date ELSE greatest(${l}.start_date, least(${l}.end_date, ${l}.moved_out_on)) END`;

/**
 * MGT-191: lease `l` keeps its room or unit from a next tenant: it isn't over, and no move-out day is recorded. With a recorded day, past or
 * ahead, the next tenant can be invited and get a lease. The invitation (portal-invite.ts), 今天, the tenant's page and the room's page ask this.
 */
export const leaseHoldsHomeSql = (l: string) =>
  `(${l}.status NOT IN ('ended','terminated','cancelled') AND NOT (${l}.status='active' AND ${l}.moved_out_on IS NOT NULL))`;

/**
 * MGT-202-AC5c, on the property's calendar, for `leases l` and `properties p`: 0 the lease somebody lives on today, 1 one that hasn't started
 * or isn't signed by everybody, 2 what is over. The tenant list and the guidance for an invitation both take the lowest first.
 */
export const LEASE_HOME_RANK = `CASE WHEN l.status IN ('ended','terminated') OR l.status='active' AND app.b124_lease_ended(l.status::text,l.terminated_on,l.moved_out_on,(now() AT TIME ZONE p.timezone)::date) THEN 2
        WHEN l.status='active' AND l.start_date<=(now() AT TIME ZONE p.timezone)::date THEN 0 ELSE 1 END`;
