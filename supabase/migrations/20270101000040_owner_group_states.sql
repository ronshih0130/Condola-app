-- PLT-60: a group of owners reads whether a monthly report is there, how the rent of a room stands and how far a repair is. Whose homes these are says app.owner_group_homes alone.
-- app.owner_space_month is the one reader of a room's payment state for a month, app.owner_space_repairs the one of its repairs; the owner's page uses both too, so both say the same.
-- Nothing is said while a connected tenant or vendor may be in the group, while LINE still has to be asked about somebody, or where these rules can't tell:
-- then the answer is the button to the signed-in page, as before. No tenant, vendor, phone, account, bill, note or title of a repair is ever given out.
-- Any month may be asked for since the owner has owned the home (Ron, 2026-12-27). Sums are those the owner's own pages show, and no other.
-- Three switches: platform_settings.owner_group as before; owner_group_amounts for sums, without which this file gives none out; owner_home_days for the owner's page.
-- What was answered is kept for ten minutes' silence as two hashes, never as words. Two new columns, new functions, and app.owner_group_waiting and app.owner_group_tap ask for one switch more.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- What was asked (question, month, rooms) and what was said, as md5. NULL = an answer from before this file, or one without a state.
ALTER TABLE app.owner_group_answers ADD COLUMN about text CHECK (about ~ '^[0-9a-f]{32}$'), ADD COLUMN said text CHECK (said ~ '^[0-9a-f]{32}$');

-- Private. May sums stand in this company's groups?
CREATE FUNCTION app.owner_group_amounts_on(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT o.feature_flags->'owner_group_amounts'='true'::jsonb AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' ? o.id::text
  FROM public.organizations o JOIN public.platform_settings f ON f.key='owner_group_amounts' WHERE o.id=p_org),false)
$$;

-- Private. Is a bill that runs over whole months really for all of them? The first bill of an older lease carries the whole lease as its period and is for its first month alone:
-- its rent line then has no period of its own (src/server/move-in-invoice.ts).
CREATE FUNCTION app.owner_space_long(p_invoice uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT i.source::text<>'move_in' OR EXISTS (SELECT 1 FROM public.invoice_lines n WHERE n.invoice_id=i.id AND n.charge_type::text='rent' AND n.service_period IS NOT NULL) FROM public.invoices i WHERE i.id=p_invoice
$$;

-- Private. The bills of one lease that are about this month: those that begin in it, and one for several months that covers all of it.
CREATE FUNCTION app.owner_space_bills(p_org uuid,p_lease uuid,p_first date) RETURNS SETOF public.invoices
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT i.* FROM public.invoices i WHERE i.org_id=p_org AND i.lease_id=p_lease AND i.status::text NOT IN ('draft','void') AND i.total_minor<>0
  AND ((i.period_start>=p_first AND i.period_start<(p_first+interval '1 month')::date) OR (i.period_start<p_first AND i.period_end>=(p_first+interval '1 month')::date-1 AND app.owner_space_long(i.id)))
$$;

-- How the rent of each room, or of each home let as a whole, stands in these months; p_months NULL = the current one, by the home's own day. The caller has checked the homes.
-- billed = the month has a bill that counts. The room, its running lease and the bills that count are those of app.b092_owner_unit; for a month that is over it is the lease that was billed then.
-- day = when it was paid (paid), reported (reported) or is due (partial, open). rest_minor = what is still open of a bill that is partly paid, until its day is over: the page names it no longer than that.
--  paid      every bill of the month is covered by confirmed payments
--  reported  a tenant's report waits for confirmation. It belongs to the lease and not to a month, so it stands before everything but paid
--  partial   a part is confirmed, open = nothing is
--  no_bill   the current month has no bill yet, vacant = nobody rents it now and nobody is about to, none = any other month without a bill
--  unclear   anything these words would be wrong for: a deposit was used, a bill was stopped, another lease in the month, one bill for several months or from one month into the next, a report that waits on the lease before
CREATE FUNCTION app.owner_space_month(p_org uuid,p_homes uuid[],p_months date[]) RETURNS TABLE(property_id uuid,unit_id uuid,room_id uuid,month date,state text,day date,today date,billed boolean,rest_minor bigint,currency text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT s.property_id,s.unit_id,s.room_id,s.first,v.state,
  CASE v.state WHEN 'paid' THEN b.paid_on WHEN 'reported' THEN w.day WHEN 'partial' THEN b.due WHEN 'open' THEN b.due END,s.today,b.n>0,
  CASE WHEN v.state='partial' AND b.due>=s.today THEN (b.total-b.confirmed)::bigint END,CASE WHEN v.state='partial' AND b.due>=s.today THEN cl.currency::text END
 FROM (SELECT p.id AS property_id,u.id AS unit_id,r.id AS room_id,d.today,m.first,(m.first+interval '1 month')::date AS after,m.first=date_trunc('month',d.today)::date AS this
   FROM public.properties p CROSS JOIN LATERAL (SELECT (clock_timestamp() AT TIME ZONE p.timezone)::date AS today) d
   CROSS JOIN LATERAL (SELECT DISTINCT date_trunc('month',x)::date AS first FROM unnest(coalesce(p_months,ARRAY[d.today])) x WHERE x IS NOT NULL) m
   JOIN public.units u ON u.org_id=p.org_id AND u.property_id=p.id AND u.archived_at IS NULL
   LEFT JOIN public.rooms r ON u.rental_mode='by_room' AND r.org_id=u.org_id AND r.unit_id=u.id AND r.archived_at IS NULL
   WHERE p.org_id=p_org AND p.id=ANY(p_homes) AND p.archived_at IS NULL AND (u.rental_mode='whole_unit' OR r.id IS NOT NULL)) s
 LEFT JOIN LATERAL (SELECT l.id,l.currency FROM public.leases l WHERE l.org_id=p_org AND l.unit_id=s.unit_id AND l.target_room_id IS NOT DISTINCT FROM s.room_id
   AND CASE WHEN s.this THEN l.status::text IN ('active','pending_signature') AND l.start_date<=s.today
    ELSE l.status::text NOT IN ('draft','cancelled') AND EXISTS (SELECT 1 FROM app.owner_space_bills(p_org,l.id,s.first) i WHERE i.total_minor>0) END ORDER BY l.start_date DESC,l.id LIMIT 1) cl ON true
 CROSS JOIN LATERAL (SELECT count(*) AS n,sum(i.total_minor) AS total,sum(least(c.confirmed,i.total_minor)) AS confirmed,min(i.due_date) FILTER (WHERE c.confirmed<i.total_minor) AS due,max(c.paid_on) AS paid_on,
    coalesce(bool_or(i.status::text='written_off' OR i.deposit_settled_minor>0 OR i.currency IS DISTINCT FROM cl.currency OR i.period_start<s.first),false) AS odd
   FROM app.owner_space_bills(p_org,cl.id,s.first) i CROSS JOIN LATERAL (SELECT coalesce(sum(a.amount_minor),0) AS confirmed,max(p.paid_on) AS paid_on FROM public.payment_allocations a
     JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id AND p.status::text='confirmed' WHERE a.org_id=p_org AND a.invoice_id=i.id) c
   WHERE i.total_minor>0) b
 CROSS JOIN LATERAL (SELECT max(p.paid_on) FILTER (WHERE p.lease_id=cl.id) AS day,coalesce(bool_or(p.lease_id<>cl.id AND l.start_date<s.after AND coalesce(p.paid_on>=s.first-interval '1 month',true)),false) AS before FROM public.payments p JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
   WHERE p.org_id=p_org AND l.unit_id=s.unit_id AND l.target_room_id IS NOT DISTINCT FROM s.room_id AND p.status::text='submitted' AND NOT p.is_deposit) w
 -- before: one that waits on an earlier lease of this room, unless it is older than the month before the one that is asked.
 -- A bill from the 15th to the 14th began in the month before, so this one isn't without.
 CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM public.leases l JOIN public.invoices i ON i.org_id=l.org_id AND i.lease_id=l.id WHERE l.org_id=p_org AND l.unit_id=s.unit_id AND l.target_room_id IS NOT DISTINCT FROM s.room_id AND (l.id=cl.id OR NOT s.this)
   AND i.status::text NOT IN ('draft','void') AND i.total_minor>0 AND i.period_start<s.first AND i.period_end>=s.first AND app.owner_space_long(i.id)) AS runs) e
 -- Another lease of this room, or one for the whole home it is in: with a bill in the month; or, in the current month, not over, and either about to begin in an empty room or not for the same space.
 CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM public.leases l WHERE l.org_id=p_org AND l.unit_id=s.unit_id AND l.id IS DISTINCT FROM cl.id AND (l.target_room_id IS NULL OR s.room_id IS NULL OR l.target_room_id=s.room_id)
   AND ((s.this AND l.status::text IN ('active','pending_signature') AND (cl.id IS NULL OR l.target_room_id IS DISTINCT FROM s.room_id)) OR EXISTS (SELECT 1 FROM app.owner_space_bills(p_org,l.id,s.first)))) AS other) o
 CROSS JOIN LATERAL (SELECT CASE WHEN o.other OR b.odd THEN 'unclear' WHEN cl.id IS NULL AND s.this THEN 'vacant'
   WHEN b.n=0 THEN CASE WHEN e.runs THEN 'unclear' WHEN NOT s.this THEN 'none' WHEN w.day IS NOT NULL THEN 'reported' WHEN w.before THEN 'unclear' ELSE 'no_bill' END
   WHEN b.confirmed>=b.total THEN 'paid' WHEN w.day IS NOT NULL THEN 'reported' WHEN w.before THEN 'unclear' WHEN b.confirmed>0 THEN 'partial' ELSE 'open' END AS state) v
$$;

-- The repairs of these homes: every open one, and those finished while one of these owners owned the home. The caller has checked the homes and whose contacts these are.
-- unit_id NULL = the whole home, room_id NULL in a flat let by the room = the whole flat. what = the kind that stands on the repair: its own label, or the older category. done = the day it was solved or closed.
-- lately = open, or finished since the first of last month, by the home's own day.
CREATE FUNCTION app.owner_space_repairs(p_org uuid,p_homes uuid[],p_owners uuid[]) RETURNS TABLE(id uuid,property_id uuid,unit_id uuid,room_id uuid,what text,status text,reported date,done date,lately boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT t.id,t.property_id,t.unit_id,t.room_id,coalesce(t.repair_category,t.category::text),t.status::text,(t.created_at AT TIME ZONE p.timezone)::date,d.done,
  coalesce(d.done>=(date_trunc('month',clock_timestamp() AT TIME ZONE p.timezone)-interval '1 month')::date,true)
 FROM public.properties p JOIN public.maintenance_tickets t ON t.org_id=p.org_id AND t.property_id=p.id
 CROSS JOIN LATERAL (SELECT CASE t.status::text WHEN 'resolved' THEN (t.resolved_at AT TIME ZONE p.timezone)::date WHEN 'closed' THEN (coalesce(t.closed_at,t.resolved_at) AT TIME ZONE p.timezone)::date END AS done) d
 WHERE p.org_id=p_org AND p.id=ANY(p_homes) AND p.archived_at IS NULL
  AND (t.status::text NOT IN ('resolved','closed','cancelled') OR EXISTS (SELECT 1 FROM public.property_owners po WHERE po.org_id=p.org_id AND po.property_id=p.id AND po.owner_contact_id=ANY(p_owners) AND daterange(po.effective_from,po.effective_to) @> d.done))
$$;

-- Private. The homes of the version of a report that its page shows, as app.statement_document works them out, and the sum it leads with. No row = that page shows no report.
-- sum only for the calculation whose page leads with one, and never below zero: that page explains it in words.
CREATE FUNCTION app.owner_report_shown(p_statement uuid) RETURNS TABLE(homes uuid[],sum_minor bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s public.owner_statements; v app.b014_statement_versions; d jsonb; m jsonb;
BEGIN
 SELECT * INTO s FROM public.owner_statements x WHERE x.id=p_statement;
 IF s.id IS NULL THEN RETURN; END IF;
 SELECT * INTO v FROM app.b014_statement_versions x WHERE x.org_id=s.org_id AND x.statement_id=s.id ORDER BY x.version_no DESC LIMIT 1;
 SELECT x.detail INTO d FROM app.owner_statement_details x WHERE x.org_id=s.org_id AND x.statement_id=s.id AND x.version_id IS NOT DISTINCT FROM v.id;
 IF d IS NULL THEN
  IF v.id IS NULL THEN RETURN QUERY SELECT ARRAY(SELECT DISTINCT l.property_id FROM public.owner_statement_lines l WHERE l.org_id=s.org_id AND l.statement_id=s.id AND l.property_id IS NOT NULL),NULL::bigint; END IF;
  RETURN;
 END IF;
 m:=d->'snapshot';
 IF (d->>'owner_contact_id'=s.owner_contact_id::text AND m->>'statement_id'=s.id::text AND m->>'currency'=s.currency::text AND m->>'period_start'=s.period_start::text
   AND m->>'period_end'=s.period_end::text AND (v.id IS NULL OR m=v.snapshot)) IS NOT TRUE THEN RETURN; END IF;
 RETURN QUERY SELECT ARRAY(SELECT x.value::uuid FROM jsonb_array_elements_text(d->'properties') x),CASE WHEN m->>'calculation_policy'='calc-s3-v1' AND (m->>'closing_minor')::bigint>=0 THEN (m->>'closing_minor')::bigint END;
END $$;

-- Private. One owner's report of a month that is over. ready = each one of the month is issued, this owner can open each of them now, and each is about homes the group shows.
-- not_yet = none was ever issued and one can still be expected, because a rent was billed while the home was theirs. none = nothing was billed, so there is none to come. button = anything else: withdrawn, a draft, unreadable, or left out.
-- An owner without an account has no page. For them the same is asked of the owner the company entered: every home in the report is theirs today. The day is said and never a sum, because no page of theirs shows one.
CREATE FUNCTION app.owner_group_report(p_org uuid,p_contact uuid,p_month date,p_day date,p_homes uuid[],p_sums boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN r.issued>0 AND r.other=0 AND r.readable AND r.day IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object('state','ready','day',r.day,'sum',CASE WHEN p_sums AND r.issued=1 AND r.account THEN r.sum::text END,'currency',CASE WHEN p_sums AND r.issued=1 AND r.account AND r.sum IS NOT NULL THEN r.currency END))
  WHEN r.issued=0 AND r.other=0 AND r.gone=0 AND NOT EXISTS (SELECT 1 FROM public.leases l JOIN public.property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id AND po.owner_contact_id=p_contact AND po.effective_from<=p_day AND (po.effective_to IS NULL OR po.effective_to>p_day)
    WHERE l.org_id=p_org AND l.property_id=ANY(p_homes) AND l.status::text IN ('active','ended','terminated') AND l.term*daterange(p_month,(p_month+interval '1 month')::date) && daterange(po.effective_from,po.effective_to)
     AND EXISTS (SELECT 1 FROM app.owner_space_bills(p_org,l.id,p_month))) THEN '{"state":"none"}'::jsonb
  WHEN r.issued=0 AND r.other=0 AND r.gone=0 AND NOT EXISTS (SELECT 1 FROM public.owner_statements s WHERE s.org_id=p_org AND s.owner_contact_id=p_contact AND s.status::text='issued' AND s.period_start>=(p_month+interval '1 month')::date) THEN '{"state":"not_yet"}'::jsonb
  ELSE '{"state":"button"}'::jsonb END
 FROM (SELECT count(*) FILTER (WHERE s.status::text='issued') AS issued,count(*) FILTER (WHERE s.status::text='draft') AS other,count(*) FILTER (WHERE s.status::text='void') AS gone,
   coalesce(bool_and(coalesce(h.homes<@p_homes AND CASE WHEN c.user_id IS NOT NULL THEN app.owner_report_reader(s.id,c.user_id,h.homes,p_day)
     ELSE c.is_owner AND c.archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM unnest(h.homes) AS x(id) WHERE NOT EXISTS (SELECT 1 FROM public.property_owners po WHERE po.org_id=p_org AND po.property_id=x.id AND po.owner_contact_id=c.id
      AND po.effective_from<=p_day AND (po.effective_to IS NULL OR po.effective_to>p_day))) END,false)) FILTER (WHERE s.status::text='issued'),false) AS readable,coalesce(bool_and(c.user_id IS NOT NULL),false) AS account,
   max((s.issued_at AT TIME ZONE o.timezone)::date) FILTER (WHERE s.status::text='issued') AS day,max(h.sum_minor) FILTER (WHERE s.status::text='issued') AS sum,max(s.currency::text) FILTER (WHERE s.status::text='issued') AS currency
  FROM public.owner_statements s JOIN public.organizations o ON o.id=s.org_id JOIN public.contacts c ON c.org_id=s.org_id AND c.id=s.owner_contact_id LEFT JOIN LATERAL app.owner_report_shown(s.id) h ON true
  WHERE s.org_id=p_org AND s.owner_contact_id=p_contact AND s.period_start>=p_month AND s.period_start<(p_month+interval '1 month')::date) r
$$;

-- The rooms and homes of this group with their names, so that the server can take the names out of a message before anybody else reads it. NULL = nothing may be read here now.
CREATE FUNCTION app.owner_group_places(p_group uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN g.ended_at IS NULL AND app.owner_group_silent(g.id) IS NULL THEN (SELECT coalesce(jsonb_agg(jsonb_build_object('home',p.id,'name',p.name,'unit',u.id,'unitLabel',u.label,'room',r.id,'roomLabel',r.label) ORDER BY p.name,p.id,u.label,r.label),'[]'::jsonb)
   FROM app.owner_group_homes(g.id) h JOIN public.properties p ON p.org_id=g.org_id AND p.id=h.property_id JOIN public.units u ON u.org_id=p.org_id AND u.property_id=p.id AND u.archived_at IS NULL
   LEFT JOIN public.rooms r ON u.rental_mode='by_room' AND r.org_id=u.org_id AND r.unit_id=u.id AND r.archived_at IS NULL WHERE u.rental_mode='whole_unit' OR r.id IS NOT NULL) END
 FROM app.owner_groups g WHERE g.id=p_group
$$;

-- The names of the people around these homes, read for one message so that the server can take them out before anybody else reads it: whoever rents or has rented there, the owners and the company's staff.
-- Nothing but names, and nothing is kept. NULL = nothing may be read here now.
CREATE FUNCTION app.owner_group_names(p_group uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN g.ended_at IS NULL AND app.owner_group_silent(g.id) IS NULL THEN (SELECT coalesce(jsonb_agg(DISTINCT x.name),'[]'::jsonb) FROM (
   SELECT unnest(ARRAY[c.display_name,c.legal_name]) AS name FROM public.contacts c WHERE c.org_id=g.org_id AND c.id IN (
     SELECT lp.contact_id FROM public.lease_parties lp JOIN public.leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id WHERE l.org_id=g.org_id AND l.property_id IN (SELECT h.property_id FROM app.owner_group_homes(g.id) h)
     UNION ALL SELECT po.owner_contact_id FROM public.property_owners po WHERE po.org_id=g.org_id AND po.property_id IN (SELECT h.property_id FROM app.owner_group_homes(g.id) h))
   UNION ALL SELECT f.display_name FROM public.org_members m JOIN public.profiles f ON f.id=m.user_id WHERE m.org_id=g.org_id) x WHERE x.name IS NOT NULL) END
 FROM app.owner_groups g WHERE g.id=p_group
$$;

-- Private. The repairs somebody asks about. p_kind = what is broken, as the reader understood it; other = something our kinds don't have; NULL = nothing was named.
-- A repair stands for a room only when it was entered for it, as on the owner's page. One for the whole home or flat, or for a room that is gone, is counted as loose, never named.
-- With a room, repairs entered as "other" are named beside those of the kind: they may be the one that is meant, and their label says what they are.
-- p_from and p_to = the first and the last month that were named: every repair that was open in them counts, if the home was one of these owners' in one of them. Without them the open ones and those finished lately; only if there is none, an older one of the
-- same kind or room, and if there are several the asker says which month.
CREATE FUNCTION app.owner_group_repairs(p_org uuid,p_homes uuid[],p_units uuid[],p_rooms uuid[],p_one boolean,p_kind text,p_owners uuid[],p_from date,p_to date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_asked integer; v_rows jsonb; v_n integer; v_places integer; v_loose integer; v_old integer; v_old_places integer; v_room boolean:=p_units IS NOT NULL;
BEGIN
 WITH spaces AS (SELECT p.id AS home,p.name,u.id AS unit,r.id AS room,u.label||coalesce(' '||r.label,'') AS label,
   NOT v_room OR EXISTS (SELECT 1 FROM ROWS FROM (unnest(p_units),unnest(p_rooms)) AS q(unit,room) WHERE q.unit=u.id AND q.room IS NOT DISTINCT FROM r.id) AS asked
  FROM public.properties p JOIN public.units u ON u.org_id=p.org_id AND u.property_id=p.id AND u.archived_at IS NULL
  LEFT JOIN public.rooms r ON u.rental_mode='by_room' AND r.org_id=u.org_id AND r.unit_id=u.id AND r.archived_at IS NULL
  WHERE p.org_id=p_org AND p.id=ANY(p_homes) AND (u.rental_mode='whole_unit' OR r.id IS NOT NULL)),
 found AS (SELECT t.id,t.property_id,t.what,t.status,t.reported,t.done,t.lately,s.*,CASE t.what WHEN '漏水' THEN 'plumbing' WHEN '電力' THEN 'electrical' WHEN '冷氣' THEN 'hvac' WHEN '熱水器' THEN 'heater' WHEN '門鎖' THEN 'locks_keys' WHEN '其他' THEN 'other' ELSE t.what END AS kind
  FROM app.owner_space_repairs(p_org,p_homes,p_owners) t CROSS JOIN LATERAL (SELECT count(*)=1 AND t.unit_id IS NOT NULL AND (t.room_id IS NOT NULL OR bool_and(x.room IS NULL)) AS exact,count(*)=0 AS gone,bool_or(x.asked) AS asked,min(x.name) AS name,min(x.label) AS label,min(x.unit::text||coalesce(x.room::text,'')) AS place FROM spaces x
   WHERE x.home=t.property_id AND (t.unit_id IS NULL OR x.unit=t.unit_id) AND (t.room_id IS NULL OR x.room IS NULL OR x.room=t.room_id)) s WHERE s.asked OR (s.gone AND NOT v_room)),
 meant AS (SELECT f.*,f.exact AND (f.kind=p_kind OR p_kind IS NULL OR v_room) AS clear FROM found f
  WHERE CASE WHEN p_from IS NULL THEN f.lately ELSE f.reported<(p_to+interval '1 month')::date AND (f.done IS NULL OR f.done>=p_from) AND EXISTS (SELECT 1 FROM public.property_owners po WHERE po.org_id=p_org AND po.property_id=f.property_id
     AND po.owner_contact_id=ANY(p_owners) AND daterange(po.effective_from,po.effective_to) && daterange(p_from,(p_to+interval '1 month')::date)) END
   AND CASE WHEN p_kind IS NULL THEN v_room OR p_from IS NOT NULL OR f.done IS NULL WHEN p_kind='other' THEN v_room ELSE f.kind IN (p_kind,'other') OR (p_kind='heater' AND f.kind='appliance') END),
 older AS (SELECT f.*,true AS clear FROM found f WHERE p_from IS NULL AND NOT f.lately AND f.exact AND (f.kind=p_kind OR (p_kind IS NULL AND v_room)) AND p_kind IS DISTINCT FROM 'other' AND NOT EXISTS (SELECT 1 FROM meant)),
 -- The open ones first, then the newest.
 shown AS (SELECT m.*,row_number() OVER (ORDER BY m.done IS NOT NULL,coalesce(m.done,m.reported) DESC,m.id) AS place_no FROM (SELECT * FROM meant UNION ALL SELECT * FROM older) m WHERE m.clear)
 SELECT (SELECT count(*) FROM spaces WHERE asked),(SELECT count(*) FROM shown),(SELECT count(DISTINCT place) FROM shown),(SELECT count(*) FROM meant WHERE exact IS NOT TRUE),(SELECT count(*) FROM older),(SELECT count(DISTINCT place) FROM older),
  (SELECT jsonb_agg(jsonb_build_object('name',name||' '||label,'what',what,'state',status,'day',coalesce(done,reported)) ORDER BY place_no) FROM shown WHERE place_no<=5)
  INTO v_asked,v_n,v_places,v_loose,v_old,v_old_places,v_rows;
 IF v_room AND v_asked=0 THEN RETURN '{"kind":"nowhere"}'; END IF;
 IF p_one IS TRUE AND v_asked>1 THEN RETURN '{"kind":"which"}'; END IF;
 -- 「冷氣修好了嗎」 without a room: only when it can be one alone.
 IF NOT v_room AND p_kind IS NOT NULL AND v_places>1 THEN RETURN '{"kind":"which"}'; END IF;
 IF v_old>v_old_places THEN RETURN '{"kind":"which_month"}'; END IF;
 RETURN jsonb_strip_nulls(jsonb_build_object('loose',nullif(v_loose,0),'month',to_char(p_from,'YYYY-MM'),'until',CASE WHEN p_to>p_from THEN to_char(p_to,'YYYY-MM') END)||CASE WHEN v_n>0 OR (NOT v_room AND p_kind IS NULL AND p_from IS NULL) THEN jsonb_build_object('kind','repairs','n',v_n,'repairs',coalesce(v_rows,'[]'::jsonb))
  ELSE jsonb_build_object('kind','no_repair','room',CASE WHEN v_room THEN true END) END);
END $$;

-- Private. What may be said now, in front of everybody who sits in the group. NULL = the helper knows no owner here. Facts only; the sentence is made by the app.
-- p_month and p_until: the first and the last month that were named; p_open: p_month was named without a year, and the year after fits as well.
-- p_units and p_rooms: the rooms that are meant, side by side; NULL = no home was named, empty = one was that isn't here. p_one: the asker named a room, not a whole home.
CREATE FUNCTION app.owner_group_facts(p_group uuid,p_version text,p_question text,p_month date,p_until date,p_open boolean,p_units uuid[],p_rooms uuid[],p_one boolean,p_kind text,p_amounts boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g app.owner_groups; v_today date; v_this date; v_month date; v_to date; v_all uuid[]; v_homes uuid[]; v_who uuid[]; v_sums boolean; v_rows jsonb; v jsonb; v_none jsonb; v_where jsonb; v_spaces integer; n integer;
BEGIN
 SELECT x.* INTO g FROM app.owner_groups x WHERE x.id=p_group;
 v_all:=ARRAY(SELECT h.property_id FROM app.owner_group_homes(g.id) h ORDER BY 1);
 IF v_all='{}' THEN RETURN NULL; END IF;
 SELECT (now() AT TIME ZONE o.timezone)::date INTO v_today FROM public.organizations o WHERE o.id=g.org_id;
 -- THE ONE PLACE for which months: any one that isn't to come, at most twelve at once, and below only while the home was these owners'. Without one the last full month for a report, and this one for a payment.
 v_this:=date_trunc('month',v_today)::date;
 v_month:=coalesce(date_trunc('month',p_month)::date,CASE p_question WHEN 'report' THEN (v_this-interval '1 month')::date ELSE v_this END);
 v_to:=CASE WHEN p_month IS NULL OR p_until IS NULL THEN v_month ELSE least(date_trunc('month',p_until)::date,v_this) END;
 -- A quote, and who has to decide, stand on the signed-in page alone.
 IF p_question NOT IN ('report','paid','repair') OR (p_question='repair' AND p_kind='quote') THEN RETURN '{"kind":"button"}'; END IF;
 -- A repair of a month to come can't be meant.
 IF p_open IS TRUE AND p_question<>'repair' THEN RETURN jsonb_build_object('kind','which_year','month',to_char(v_month,'YYYY-MM'),'or',to_char(v_month+interval '1 year','YYYY-MM')); END IF;
 v_month:=greatest(v_month,(v_to-interval '11 months')::date);
 v_none:=jsonb_strip_nulls(jsonb_build_object('kind','none','month',to_char(v_month,'YYYY-MM'),'until',CASE WHEN v_to>v_month THEN to_char(v_to,'YYYY-MM') END));
 -- Several reports stand on their page.
 IF p_question='report' AND v_to>v_month THEN RETURN '{"kind":"button"}'; END IF;
 v:=jsonb_build_object('kind','button','month',to_char(v_month,'YYYY-MM'));
 -- Who else reads it. Nobody is guessed about: whoever LINE still has to be asked about holds it back.
 IF app.owner_group_others(g.id) OR EXISTS (SELECT 1 FROM app.owner_group_homes(g.id) h WHERE h.fresh IS NOT TRUE)
  OR EXISTS (SELECT 1 FROM app.owner_group_to_ask(g.line_channel_id,g.group_hash,p_version) a WHERE a.needed) THEN
  -- A home that isn't here, asked about without a month we are sure of: the button names none either.
  RETURN CASE WHEN p_units='{}' AND p_month IS NULL THEN '{"kind":"button"}'::jsonb ELSE v END; END IF;
 -- What was named has to be one of the group's own homes, whoever says so.
 v_homes:=CASE WHEN p_units IS NULL THEN v_all ELSE ARRAY(SELECT DISTINCT u.property_id FROM public.units u WHERE u.org_id=g.org_id AND u.id=ANY(p_units) AND u.property_id=ANY(v_all) ORDER BY 1) END;
 IF v_homes='{}' THEN RETURN '{"kind":"nowhere"}'; END IF;
 -- Every answer says which homes it is about. A report is about all its owner's homes here, whichever was named.
 SELECT jsonb_build_object('where',jsonb_agg(DISTINCT p.name)) INTO v_where FROM public.properties p WHERE p.org_id=g.org_id AND (p.id=ANY(v_homes) OR (p_question='report' AND p.id=ANY(v_all) AND EXISTS (SELECT 1 FROM app.owner_group_linked(g.id) l
   JOIN public.property_owners po ON po.org_id=g.org_id AND po.owner_contact_id=l.contact_id AND po.effective_from<=v_today AND (po.effective_to IS NULL OR po.effective_to>v_today) JOIN public.property_owners mine ON mine.org_id=g.org_id AND mine.owner_contact_id=l.contact_id AND mine.effective_from<=v_today AND (mine.effective_to IS NULL OR mine.effective_to>v_today)
   WHERE po.property_id=ANY(v_homes) AND mine.property_id=p.id)));
 v_none:=v_none||v_where;
 IF v_month>v_this OR v_to<v_month THEN RETURN v_none; END IF;
 IF p_question='report' AND v_month=v_this THEN RETURN jsonb_build_object('kind','running','month',to_char(v_month,'YYYY-MM'))||v_where; END IF;
 v_who:=ARRAY(SELECT l.contact_id FROM app.owner_group_linked(g.id) l);
 IF p_question='repair' THEN RETURN app.owner_group_repairs(g.org_id,v_homes,p_units,p_rooms,p_one,p_kind,v_who,CASE WHEN p_month IS NOT NULL THEN v_month END,v_to)||v_where; END IF;
 v_sums:=p_amounts IS TRUE AND app.owner_group_amounts_on(g.org_id);
 IF p_question='report' THEN
  SELECT coalesce(jsonb_agg(DISTINCT x.said),'[]'::jsonb),count(*) INTO v_rows,n FROM (SELECT app.owner_group_report(g.org_id,l.contact_id,v_month,v_today,v_all,v_sums) AS said FROM app.owner_group_linked(g.id) l
    WHERE EXISTS (SELECT 1 FROM public.property_owners po WHERE po.org_id=g.org_id AND po.owner_contact_id=l.contact_id AND po.property_id=ANY(v_homes) AND po.effective_from<=v_today AND (po.effective_to IS NULL OR po.effective_to>v_today))) x;
  IF n=0 OR v_rows @> '[{"state":"button"}]' THEN RETURN v; END IF;
  -- Several owners whose reports stand differently: the asker says which home. Where that can't tell them apart, because the home has several owners, several homes were named or two have the same name, the reports' page does.
  IF jsonb_array_length(v_rows)>1 AND (cardinality(v_homes)=1 OR (p_units IS NOT NULL AND (p_one IS NOT TRUE OR (SELECT count(DISTINCT p.name) FROM public.properties p WHERE p.org_id=g.org_id AND p.id=ANY(v_homes))<cardinality(v_homes)))) THEN RETURN v; END IF;
  IF jsonb_array_length(v_rows)>1 THEN RETURN jsonb_build_object('kind','which_report','month',to_char(v_month,'YYYY-MM')); END IF;
  IF v_rows @> '[{"state":"none"}]' THEN RETURN v_none; END IF;
  -- The sum is one owner's.
  RETURN jsonb_build_object('kind','report','month',to_char(v_month,'YYYY-MM'))||v_where||CASE WHEN n=1 THEN v_rows->0 ELSE (v_rows->0)-'sum'-'currency' END;
 END IF;
 -- One row for each room and month. A month before the home was theirs is like one without anything.
 WITH cells AS MATERIALIZED (SELECT m.unit_id,m.room_id,m.month,row_number() OVER (PARTITION BY m.month ORDER BY p.name,p.id,u.label,r.label) AS place,o.own,CASE WHEN o.own THEN m.state ELSE 'none' END AS state,
   jsonb_strip_nulls(jsonb_build_object('name',p.name||' '||u.label||coalesce(' '||r.label,''),'month',CASE WHEN v_to>v_month THEN to_char(m.month,'YYYY-MM') END)
    ||CASE WHEN o.own THEN jsonb_build_object('state',m.state,'day',m.day,'today',CASE WHEN m.day=m.today THEN true END,'billed',CASE WHEN m.billed THEN true END,'rest',CASE WHEN v_sums THEN m.rest_minor::text END,'currency',CASE WHEN v_sums THEN m.currency END) ELSE '{"state":"none"}' END) AS said
  FROM app.owner_space_month(g.org_id,v_homes,ARRAY(SELECT x::date FROM generate_series(v_month::timestamp,v_to::timestamp,interval '1 month') x)) m JOIN public.properties p ON p.id=m.property_id JOIN public.units u ON u.id=m.unit_id LEFT JOIN public.rooms r ON r.id=m.room_id
   CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM public.property_owners po WHERE po.org_id=g.org_id AND po.property_id=m.property_id AND po.owner_contact_id=ANY(v_who)
    AND daterange(po.effective_from,po.effective_to) && daterange(m.month,(m.month+interval '1 month')::date)) AS own) o
  WHERE p_units IS NULL OR EXISTS (SELECT 1 FROM ROWS FROM (unnest(p_units),unnest(p_rooms)) AS q(unit,room) WHERE q.unit=m.unit_id AND q.room IS NOT DISTINCT FROM m.room_id)),
 -- The rooms with anything at all in these months. Months without anything are counted for them alone; a room that was named and has nothing is said by name.
 seen AS (SELECT DISTINCT c.said->>'name' AS name,c.unit_id,c.room_id FROM cells c WHERE c.state NOT IN ('vacant','none')),
 -- Over several months: what isn't paid, first what is open, then what waits, then what these rules can't tell; the newest month first.
 other AS (SELECT c.said,row_number() OVER (ORDER BY CASE c.state WHEN 'partial' THEN 1 WHEN 'open' THEN 1 WHEN 'reported' THEN 2 WHEN 'unclear' THEN 3 ELSE 4 END,c.month DESC,c.place) AS no FROM cells c WHERE c.state NOT IN ('paid','vacant','none'))
 SELECT (SELECT count(DISTINCT (c.unit_id,c.room_id)) FROM cells c),(SELECT count(*) FROM cells c WHERE c.state<>'none' AND (v_to=v_month OR c.state<>'vacant')),
  CASE WHEN v_to>v_month THEN jsonb_build_object('kind','span','month',to_char(v_month,'YYYY-MM'),'until',to_char(v_to,'YYYY-MM'),'paid',(SELECT count(*) FROM cells c WHERE c.state='paid'),'n',(SELECT count(*) FROM other),'blank',(SELECT count(*) FROM cells c JOIN seen s ON s.unit_id=c.unit_id AND s.room_id IS NOT DISTINCT FROM c.room_id WHERE c.state IN ('vacant','none')),
    'spaces',(SELECT count(*) FROM seen),'name',(SELECT min(s.name) FROM seen s),
    'empty',(SELECT coalesce(jsonb_agg(x.name ORDER BY x.name),'[]'::jsonb) FROM (SELECT DISTINCT c.said->>'name' AS name FROM cells c WHERE p_units IS NOT NULL AND NOT EXISTS (SELECT 1 FROM seen s WHERE s.unit_id=c.unit_id AND s.room_id IS NOT DISTINCT FROM c.room_id) ORDER BY 1) x),
    'rooms',(SELECT coalesce(jsonb_agg(x.said ORDER BY x.no),'[]'::jsonb) FROM other x WHERE x.no<=5))
   ELSE jsonb_build_object('kind','rooms','month',to_char(v_month,'YYYY-MM'),'rooms',(SELECT coalesce(jsonb_agg(c.said ORDER BY c.place),'[]'::jsonb) FROM cells c)) END INTO v_spaces,n,v_rows;
 IF v_spaces=0 THEN RETURN CASE WHEN p_units IS NULL THEN v ELSE '{"kind":"nowhere"}'::jsonb END; END IF;
 IF p_one IS TRUE AND v_spaces>1 THEN RETURN '{"kind":"which"}'; END IF;
 RETURN CASE WHEN n=0 THEN v_none ELSE v_rows||v_where END;
END $$;

-- The answer to one question, counted. Everything is checked again from the start: time has passed since the message was read. NULL = say nothing.
-- The same question about the same rooms isn't answered twice within ten minutes, unless the answer has changed. One that is just on its way counts for a minute.
CREATE FUNCTION app.owner_group_reply(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[],p_question text,p_month date,p_until date,p_open boolean,p_units uuid[],p_rooms uuid[],p_one boolean,p_kind text,p_amounts boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE h jsonb:=app.owner_group_heard(p_channel,p_group_hash,p_identity_hash,p_at,p_version,p_policies); g app.owner_groups; v_facts jsonb; v_about text; v_said text; v_id uuid;
BEGIN
 IF h->>'do' IS DISTINCT FROM 'read' OR p_question IS NULL OR p_question NOT IN ('report','paid','repair') THEN RETURN NULL; END IF;
 -- app.owner_group_heard holds the group's row, so two questions are answered one after the other.
 SELECT x.* INTO g FROM app.owner_groups x WHERE x.id=(h->>'groupId')::uuid;
 v_facts:=app.owner_group_facts(g.id,p_version,p_question,p_month,p_until,p_open,p_units,p_rooms,p_one,p_kind,p_amounts);
 IF v_facts IS NULL THEN RETURN NULL; END IF;
 v_about:=md5(jsonb_build_array(p_question,p_month,p_until,p_open,p_units,p_rooms,p_one,p_kind)::text); v_said:=md5(v_facts::text);
 IF EXISTS (SELECT 1 FROM app.owner_group_answers a WHERE a.group_id=g.id AND a.question=p_question AND a.about=v_about AND a.said=v_said
   AND (a.accepted_at>clock_timestamp()-interval '10 minutes' OR (a.accepted_at IS NULL AND a.created_at>clock_timestamp()-interval '1 minute'))) THEN RETURN NULL; END IF;
 INSERT INTO app.owner_group_days AS d (group_id,day,answer_count) SELECT g.id,(now() AT TIME ZONE o.timezone)::date,1 FROM public.organizations o WHERE o.id=g.org_id
  ON CONFLICT (group_id,day) DO UPDATE SET answer_count=d.answer_count+1 WHERE d.answer_count<30;
 IF NOT FOUND THEN RETURN NULL; END IF;
 INSERT INTO app.owner_group_answers(group_id,question,about,said) VALUES(g.id,p_question,v_about,v_said) RETURNING id INTO v_id;
 RETURN jsonb_build_object('id',v_id,'orgId',g.org_id,'facts',v_facts);
END $$;

-- Asked right before the reply goes to LINE: would the same be said now? False = nothing is sent.
CREATE FUNCTION app.owner_group_reply_holds(p_answer uuid,p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[],p_question text,p_month date,p_until date,p_open boolean,p_units uuid[],p_rooms uuid[],p_one boolean,p_kind text,p_amounts boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE h jsonb:=app.owner_group_heard(p_channel,p_group_hash,p_identity_hash,p_at,p_version,p_policies);
BEGIN
 IF h->>'do' IS DISTINCT FROM 'read' THEN RETURN false; END IF;
 RETURN EXISTS (SELECT 1 FROM app.owner_group_answers a WHERE a.id=p_answer AND a.accepted_at IS NULL AND a.group_id=(h->>'groupId')::uuid
  AND a.said=md5(app.owner_group_facts(a.group_id,p_version,p_question,p_month,p_until,p_open,p_units,p_rooms,p_one,p_kind,p_amounts)::text));
END $$;

-- The notice says that answers may name amounts, so no group starts while that switch is off for the company: neither on the page nor by a tap in LINE. A group that runs already goes on without sums.
-- All as before but for that and one thing more: a tap starts a group only for somebody who works for one company in all, whichever switches the others have. The group may be meant for another one. The panel says the same.
-- Private. One company in all, whatever is switched on there: none besides it where this person works, and nobody else has connected the same LINE account.
CREATE FUNCTION app.staff_line_alone(p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT count(*)=1 FROM public.org_members m JOIN public.organizations o ON o.id=m.org_id WHERE m.user_id=p_user AND m.status IN ('active','invited') AND o.environment='live'
  AND NOT EXISTS (SELECT 1 FROM app.staff_line_accounts s JOIN app.staff_line_accounts other ON other.identity_hash=s.identity_hash AND other.user_id<>s.user_id WHERE s.user_id=p_user)
$$;
CREATE OR REPLACE FUNCTION app.staff_line_status(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=app.staff_line_me(p_org);
BEGIN
 RETURN jsonb_build_object('may',app.staff_line_may(p_org,uid),'open',p_org=ANY(app.staff_line_orgs(uid)),'several',app.staff_line_alone(uid) IS NOT TRUE,
  'connected',(SELECT s.connected_at FROM app.staff_line_accounts s WHERE s.org_id=p_org AND s.user_id=uid));
END $$;
CREATE OR REPLACE FUNCTION app.owner_group_waiting(p_org uuid,p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_may(p_org);
 RETURN coalesce((SELECT jsonb_build_object('name',g.shown_name,'started',true) FROM app.owner_groups g WHERE g.token_hash=p_token_hash AND g.org_id=p_org AND g.ended_at IS NULL),
  (SELECT jsonb_build_object('name',i.shown_name,'started',false) FROM app.owner_group_invites i WHERE i.token_hash=p_token_hash AND i.expires_at>clock_timestamp()
   AND app.owner_group_on(p_org) AND app.owner_group_amounts_on(p_org) AND app.owner_group_startable(i.line_channel_id) AND app.b137_channel_active(p_org,i.line_channel_id)));
END $$;
CREATE OR REPLACE FUNCTION app.owner_group_tap(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE i app.owner_group_invites; v_orgs uuid[]:='{}'; v_users uuid[]; v_id uuid;
BEGIN
 PERFORM app.owner_group_lock(p_group_hash);
 SELECT x.* INTO i FROM app.owner_group_invites x WHERE x.line_channel_id=p_channel AND x.group_hash=p_group_hash AND x.expires_at>clock_timestamp() AND x.joined_at<=p_at FOR UPDATE;
 IF i.token_hash IS NULL OR i.tap_token IS DISTINCT FROM i.token_hash OR app.staff_line_on() IS NOT TRUE OR app.owner_group_startable(p_channel) IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT array_agg(DISTINCT s.user_id) INTO v_users FROM app.staff_line_accounts s
  WHERE s.identity_hash=p_identity_hash AND app.staff_line_may(s.org_id,s.user_id) AND app.staff_line_channel(s.org_id)=p_channel;
 -- All companies of the person count, also one where they haven't connected: the group may be meant for that one.
 IF cardinality(v_users)=1 THEN v_orgs:=app.staff_line_orgs(v_users[1]); END IF;
 IF cardinality(v_orgs)=1 AND i.shown_name IS NOT NULL AND app.owner_group_amounts_on(v_orgs[1]) AND app.staff_line_alone(v_users[1]) THEN
  DELETE FROM app.owner_group_invites x WHERE x.token_hash=i.token_hash;
  INSERT INTO app.owner_groups(org_id,line_channel_id,group_hash,token_hash,joined_at,shown_name) VALUES(v_orgs[1],i.line_channel_id,i.group_hash,i.token_hash,i.joined_at,i.shown_name) RETURNING id INTO v_id;
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
   VALUES(v_orgs[1],v_users[1],'app','owner_groups',v_id::text,'insert','owner_group_started','{"by":"line"}');
  RETURN '{"do":"tell","round":0}';
 END IF;
 IF i.shown_at>clock_timestamp()-interval '10 minutes' THEN RETURN '{"do":"silent"}'; END IF;
 UPDATE app.owner_group_invites x SET shown_at=clock_timestamp() WHERE x.token_hash=i.token_hash;
 RETURN jsonb_build_object('do','card','joined',round(extract(epoch FROM i.joined_at)*1000));
END $$;

REVOKE ALL ON FUNCTION app.owner_group_amounts_on(uuid), app.owner_space_long(uuid), app.owner_space_bills(uuid,uuid,date), app.owner_space_month(uuid,uuid[],date[]), app.owner_space_repairs(uuid,uuid[],uuid[]), app.owner_report_shown(uuid), app.owner_group_report(uuid,uuid,date,date,uuid[],boolean), app.owner_group_places(uuid),
 app.owner_group_repairs(uuid,uuid[],uuid[],uuid[],boolean,text,uuid[],date,date), app.owner_group_names(uuid), app.staff_line_alone(uuid), app.owner_group_facts(uuid,text,text,date,date,boolean,uuid[],uuid[],boolean,text,boolean), app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_reply_holds(uuid,uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_space_month(uuid,uuid[],date[]), app.owner_space_repairs(uuid,uuid[],uuid[]), app.owner_group_places(uuid), app.owner_group_names(uuid), app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_reply_holds(uuid,uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean) TO service_role;
COMMIT;
