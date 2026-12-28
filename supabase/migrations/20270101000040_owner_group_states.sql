-- PLT-60: a group of owners reads whether a monthly report is there, how the rent of a room stands and how far a repair is. Whose homes these are says app.owner_group_homes alone.
-- app.owner_space_month is the one reader of a room's payment state for a month, app.owner_space_repairs the one of its repairs; the owner's page uses both too, so both say the same.
-- Nothing is said while a connected tenant or vendor may be in the group, while LINE still has to be asked about somebody, or where these rules can't tell:
-- then the answer is the button to the signed-in page, as before. No tenant, vendor, phone, account, bill, note or title of a repair is ever given out.
-- Three switches: platform_settings.owner_group as before; owner_group_amounts for sums, without which this file gives none out; owner_home_days for the owner's page.
-- What was answered is kept for ten minutes' silence as two hashes, never as words. Two new columns, new functions, and nothing existing is changed.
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

-- How the rent of each room, or of each home let as a whole, stands in these months; p_months NULL = the current one, by the home's own day. The caller has checked the homes.
-- billed = the month has a bill that counts. The room, its running lease and the bills that count are those of app.b092_owner_unit. day = when it was paid (paid), reported (reported) or is due (partial, open).
--  paid      every bill of the month is covered by confirmed payments
--  reported  a tenant's report waits for confirmation. It belongs to the lease and not to a month, so it stands before everything but paid
--  partial   a part is confirmed, open = nothing is
--  no_bill   the current month has no bill yet, vacant = nobody rents it now and nobody is about to
--  unclear   anything these words would be wrong for: a deposit was used, a bill was stopped, another lease in the month, one bill for several months or from one month into the next, a past month without a bill, a report that waits on the lease before
CREATE FUNCTION app.owner_space_month(p_org uuid,p_homes uuid[],p_months date[]) RETURNS TABLE(property_id uuid,unit_id uuid,room_id uuid,month date,state text,day date,today date,billed boolean,rest_minor bigint,currency text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT s.property_id,s.unit_id,s.room_id,s.first,v.state,
  CASE v.state WHEN 'paid' THEN b.paid_on WHEN 'reported' THEN w.day WHEN 'partial' THEN b.due WHEN 'open' THEN b.due END,s.today,b.n>0,
  CASE WHEN v.state='partial' THEN (b.total-b.confirmed)::bigint END,CASE WHEN v.state='partial' THEN cl.currency::text END
 FROM (SELECT p.id AS property_id,u.id AS unit_id,r.id AS room_id,d.today,m.first,(m.first+interval '1 month')::date AS after
   FROM public.properties p CROSS JOIN LATERAL (SELECT (clock_timestamp() AT TIME ZONE p.timezone)::date AS today) d
   CROSS JOIN LATERAL (SELECT DISTINCT date_trunc('month',x)::date AS first FROM unnest(coalesce(p_months,ARRAY[d.today])) x WHERE x IS NOT NULL) m
   JOIN public.units u ON u.org_id=p.org_id AND u.property_id=p.id AND u.archived_at IS NULL
   LEFT JOIN public.rooms r ON u.rental_mode='by_room' AND r.org_id=u.org_id AND r.unit_id=u.id AND r.archived_at IS NULL
   WHERE p.org_id=p_org AND p.id=ANY(p_homes) AND p.archived_at IS NULL AND (u.rental_mode='whole_unit' OR r.id IS NOT NULL)) s
 LEFT JOIN LATERAL (SELECT l.id,l.currency FROM public.leases l WHERE l.org_id=p_org AND l.unit_id=s.unit_id AND l.target_room_id IS NOT DISTINCT FROM s.room_id
   AND l.status::text IN ('active','pending_signature') AND l.start_date<=s.today ORDER BY l.start_date DESC,l.id LIMIT 1) cl ON true
 CROSS JOIN LATERAL (SELECT count(*) AS n,sum(i.total_minor) AS total,sum(least(c.confirmed,i.total_minor)) AS confirmed,min(i.due_date) FILTER (WHERE c.confirmed<i.total_minor) AS due,max(c.paid_on) AS paid_on,
    coalesce(bool_or(i.status::text='written_off' OR i.deposit_settled_minor>0 OR i.currency IS DISTINCT FROM cl.currency OR i.period_start<s.first),false) AS odd
   FROM public.invoices i CROSS JOIN LATERAL (SELECT coalesce(sum(a.amount_minor),0) AS confirmed,max(p.paid_on) AS paid_on FROM public.payment_allocations a
     JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id AND p.status::text='confirmed' WHERE a.org_id=p_org AND a.invoice_id=i.id) c
   WHERE i.org_id=p_org AND i.lease_id=cl.id AND i.status::text NOT IN ('draft','void') AND i.total_minor>0
    AND ((i.period_start>=s.first AND i.period_start<s.after) OR (i.period_start<s.first AND i.period_end>=s.after-1 AND app.owner_space_long(i.id)))) b
 CROSS JOIN LATERAL (SELECT max(p.paid_on) FILTER (WHERE p.lease_id=cl.id) AS day,coalesce(bool_or(p.lease_id<>cl.id AND coalesce(p.paid_on>=s.first-interval '1 month',true)),false) AS before FROM public.payments p JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
   WHERE p.org_id=p_org AND l.unit_id=s.unit_id AND l.target_room_id IS NOT DISTINCT FROM s.room_id AND p.status::text='submitted' AND NOT p.is_deposit) w
 -- before: one that waits on an earlier lease of this room, unless it is older than the month before the one that is asked.
 -- A bill from the 15th to the 14th began in the month before, so this one isn't without.
 CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM public.invoices i WHERE i.org_id=p_org AND i.lease_id=cl.id AND i.status::text NOT IN ('draft','void') AND i.total_minor>0 AND i.period_start<s.first AND i.period_end>=s.first) AS runs) e
 -- Another lease of this room, or one for the whole home it is in: with a bill in the month; or not over, and either about to begin in an empty room or not for the same space.
 CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM public.leases l WHERE l.org_id=p_org AND l.unit_id=s.unit_id AND l.id IS DISTINCT FROM cl.id AND (l.target_room_id IS NULL OR s.room_id IS NULL OR l.target_room_id=s.room_id)
   AND ((l.status::text IN ('active','pending_signature') AND (cl.id IS NULL OR l.target_room_id IS DISTINCT FROM s.room_id))
    OR EXISTS (SELECT 1 FROM public.invoices i WHERE i.org_id=p_org AND i.lease_id=l.id AND i.status::text NOT IN ('draft','void') AND i.total_minor<>0
     AND ((i.period_start>=s.first AND i.period_start<s.after) OR (i.period_start<s.first AND i.period_end>=s.after-1 AND app.owner_space_long(i.id)))))) AS other) o
 CROSS JOIN LATERAL (SELECT s.first=date_trunc('month',s.today)::date AS now) t
 CROSS JOIN LATERAL (SELECT CASE WHEN o.other OR b.odd THEN 'unclear' WHEN cl.id IS NULL THEN CASE WHEN t.now THEN 'vacant' ELSE 'unclear' END
   WHEN b.n=0 THEN CASE WHEN NOT t.now OR e.runs THEN 'unclear' WHEN w.day IS NOT NULL THEN 'reported' WHEN w.before THEN 'unclear' ELSE 'no_bill' END
   WHEN b.confirmed>=b.total THEN 'paid' WHEN w.day IS NOT NULL THEN 'reported' WHEN w.before THEN 'unclear' WHEN b.confirmed>0 THEN 'partial' ELSE 'open' END AS state) v
$$;

-- The repairs of these homes that matter now: every open one, and those finished since the first of last month, by the home's own day. The caller has checked the homes.
-- unit_id NULL = the whole home, room_id NULL in a flat let by the room = the whole flat. what = the kind that stands on the repair: its own label, or the older category. done = the day it was solved or closed.
CREATE FUNCTION app.owner_space_repairs(p_org uuid,p_homes uuid[]) RETURNS TABLE(id uuid,property_id uuid,unit_id uuid,room_id uuid,what text,status text,reported date,done date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT t.id,t.property_id,t.unit_id,t.room_id,coalesce(t.repair_category,t.category::text),t.status::text,(t.created_at AT TIME ZONE p.timezone)::date,d.done
 FROM public.properties p JOIN public.maintenance_tickets t ON t.org_id=p.org_id AND t.property_id=p.id
 CROSS JOIN LATERAL (SELECT CASE t.status::text WHEN 'resolved' THEN (t.resolved_at AT TIME ZONE p.timezone)::date WHEN 'closed' THEN (coalesce(t.closed_at,t.resolved_at) AT TIME ZONE p.timezone)::date END AS done) d
 WHERE p.org_id=p_org AND p.id=ANY(p_homes) AND p.archived_at IS NULL
  AND (t.status::text NOT IN ('resolved','closed','cancelled') OR d.done>=(date_trunc('month',clock_timestamp() AT TIME ZONE p.timezone)-interval '1 month')::date)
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
-- not_yet = none was ever issued and one can still be expected. button = anything else: withdrawn, a draft, unreadable, nothing let.
CREATE FUNCTION app.owner_group_report(p_org uuid,p_contact uuid,p_month date,p_day date,p_homes uuid[],p_sums boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN r.issued>0 AND r.other=0 AND r.readable AND r.day IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object('state','ready','day',r.day,'sum',CASE WHEN p_sums AND r.issued=1 THEN r.sum::text END,'currency',CASE WHEN p_sums AND r.issued=1 AND r.sum IS NOT NULL THEN r.currency END))
  WHEN r.issued=0 AND r.other=0 AND r.gone=0 AND NOT EXISTS (SELECT 1 FROM public.owner_statements s WHERE s.org_id=p_org AND s.owner_contact_id=p_contact AND s.status::text='issued' AND s.period_start>=(p_month+interval '1 month')::date)
   AND EXISTS (SELECT 1 FROM public.leases l JOIN public.property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id AND po.owner_contact_id=p_contact AND po.effective_from<=p_day AND (po.effective_to IS NULL OR po.effective_to>p_day)
    WHERE l.org_id=p_org AND l.property_id=ANY(p_homes) AND l.status::text IN ('active','ended','terminated') AND l.term*daterange(p_month,(p_month+interval '1 month')::date) && daterange(po.effective_from,po.effective_to)) THEN '{"state":"not_yet"}'::jsonb
  ELSE '{"state":"button"}'::jsonb END
 FROM (SELECT count(*) FILTER (WHERE s.status::text='issued') AS issued,count(*) FILTER (WHERE s.status::text='draft') AS other,count(*) FILTER (WHERE s.status::text='void') AS gone,
   coalesce(bool_and(coalesce(app.owner_report_reader(s.id,c.user_id,h.homes,p_day) AND h.homes<@p_homes,false)) FILTER (WHERE s.status::text='issued'),false) AS readable,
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

-- Private. The repairs somebody asks about. p_kind = what is broken, as the reader understood it; other = something our kinds don't have; NULL = nothing was named.
-- A repair stands for a room only when it was entered for it, as on the owner's page. One for the whole home or flat, or for a room that is gone, is counted as loose, never named.
-- With a room, repairs entered as "other" are named beside those of the kind: they may be the one that is meant, and their label says what they are.
CREATE FUNCTION app.owner_group_repairs(p_org uuid,p_homes uuid[],p_named boolean,p_units uuid[],p_rooms uuid[],p_one boolean,p_kind text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_asked integer; v_rows jsonb; v_n integer; v_places integer; v_loose integer; v_room boolean:=p_units IS NOT NULL;
BEGIN
 WITH spaces AS (SELECT p.id AS home,p.name,u.id AS unit,r.id AS room,u.label||coalesce(' '||r.label,'') AS label,
   NOT v_room OR EXISTS (SELECT 1 FROM ROWS FROM (unnest(p_units),unnest(p_rooms)) AS q(unit,room) WHERE q.unit=u.id AND q.room IS NOT DISTINCT FROM r.id) AS asked
  FROM public.properties p JOIN public.units u ON u.org_id=p.org_id AND u.property_id=p.id AND u.archived_at IS NULL
  LEFT JOIN public.rooms r ON u.rental_mode='by_room' AND r.org_id=u.org_id AND r.unit_id=u.id AND r.archived_at IS NULL
  WHERE p.org_id=p_org AND p.id=ANY(p_homes) AND (u.rental_mode='whole_unit' OR r.id IS NOT NULL)),
 found AS (SELECT t.id,t.what,t.status,t.reported,t.done,s.*,CASE t.what WHEN '漏水' THEN 'plumbing' WHEN '電力' THEN 'electrical' WHEN '冷氣' THEN 'hvac' WHEN '熱水器' THEN 'heater' WHEN '門鎖' THEN 'locks_keys' WHEN '其他' THEN 'other' ELSE t.what END AS kind
  FROM app.owner_space_repairs(p_org,p_homes) t CROSS JOIN LATERAL (SELECT count(*)=1 AND t.unit_id IS NOT NULL AND (t.room_id IS NOT NULL OR bool_and(x.room IS NULL)) AS exact,count(*)=0 AS gone,bool_or(x.asked) AS asked,min(x.name) AS name,min(x.label) AS label,min(x.unit::text||coalesce(x.room::text,'')) AS place FROM spaces x
   WHERE x.home=t.property_id AND (t.unit_id IS NULL OR x.unit=t.unit_id) AND (t.room_id IS NULL OR x.room IS NULL OR x.room=t.room_id)) s WHERE s.asked OR (s.gone AND NOT v_room)),
 meant AS (SELECT f.*,f.exact AND (f.kind=p_kind OR p_kind IS NULL OR v_room) AS clear FROM found f
  WHERE CASE WHEN p_kind IS NULL THEN v_room OR f.done IS NULL WHEN p_kind='other' THEN v_room ELSE f.kind IN (p_kind,'other') OR (p_kind='heater' AND f.kind='appliance') END),
 -- The open ones first, then the newest.
 shown AS (SELECT m.*,row_number() OVER (ORDER BY m.done IS NOT NULL,coalesce(m.done,m.reported) DESC,m.id) AS place_no FROM meant m WHERE m.clear)
 SELECT (SELECT count(*) FROM spaces WHERE asked),(SELECT count(*) FROM shown),(SELECT count(DISTINCT place) FROM shown),(SELECT count(*) FROM meant WHERE exact IS NOT TRUE),
  (SELECT jsonb_agg(jsonb_build_object('name',CASE WHEN p_named THEN name||' ' ELSE '' END||label,'what',what,'state',status,'day',coalesce(done,reported)) ORDER BY place_no) FROM shown WHERE place_no<=5)
  INTO v_asked,v_n,v_places,v_loose,v_rows;
 IF v_room AND v_asked=0 THEN RETURN '{"kind":"nowhere"}'; END IF;
 IF p_one IS TRUE AND v_asked>1 THEN RETURN '{"kind":"which"}'; END IF;
 -- 「冷氣修好了嗎」 without a room: only when it can be one alone.
 IF NOT v_room AND p_kind IS NOT NULL AND v_places>1 THEN RETURN '{"kind":"which"}'; END IF;
 RETURN jsonb_strip_nulls(jsonb_build_object('loose',nullif(v_loose,0))||CASE WHEN v_n>0 OR (NOT v_room AND p_kind IS NULL) THEN jsonb_build_object('kind','repairs','n',v_n,'repairs',coalesce(v_rows,'[]'::jsonb)) ELSE jsonb_build_object('kind','no_repair','room',CASE WHEN v_room THEN true END) END);
END $$;

-- Private. What may be said now, in front of everybody who sits in the group. NULL = the helper knows no owner here. Facts only; the sentence is made by the app.
-- p_units and p_rooms: the rooms that are meant, side by side; NULL = no home was named, empty = one was that isn't here. p_one: the asker named a room, not a whole home.
CREATE FUNCTION app.owner_group_facts(p_group uuid,p_version text,p_question text,p_month date,p_units uuid[],p_rooms uuid[],p_one boolean,p_kind text,p_amounts boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g app.owner_groups; v_today date; v_this date; v_last date; v_month date; v_all uuid[]; v_homes uuid[]; v_sums boolean; v_rows jsonb; v jsonb; n integer;
BEGIN
 SELECT x.* INTO g FROM app.owner_groups x WHERE x.id=p_group;
 v_all:=ARRAY(SELECT h.property_id FROM app.owner_group_homes(g.id) h ORDER BY 1);
 IF v_all='{}' THEN RETURN NULL; END IF;
 SELECT (now() AT TIME ZONE o.timezone)::date INTO v_today FROM public.organizations o WHERE o.id=g.org_id;
 -- THE ONE PLACE for how far back: this month and the one before. For repairs it is app.owner_space_repairs, and a month that was named changes nothing.
 v_this:=date_trunc('month',v_today)::date; v_last:=(v_this-interval '1 month')::date;
 v_month:=coalesce(date_trunc('month',p_month)::date,CASE p_question WHEN 'report' THEN v_last ELSE v_this END);
 -- A quote, and who has to decide, stand on the signed-in page alone.
 IF p_question NOT IN ('report','paid','repair') OR (p_question='repair' AND p_kind='quote') THEN RETURN '{"kind":"button"}'; END IF;
 IF p_question<>'repair' AND v_month NOT IN (v_last,v_this) THEN RETURN jsonb_build_object('kind','months','from',to_char(v_last,'YYYY-MM'),'to',to_char(v_this,'YYYY-MM')); END IF;
 IF p_question='report' AND v_month=v_this THEN RETURN jsonb_build_object('kind','running','month',to_char(v_month,'YYYY-MM')); END IF;
 v:=jsonb_build_object('kind','button','month',to_char(v_month,'YYYY-MM'));
 -- Who else reads it. Nobody is guessed about: whoever LINE still has to be asked about holds it back.
 IF app.owner_group_others(g.id) OR EXISTS (SELECT 1 FROM app.owner_group_homes(g.id) h WHERE h.fresh IS NOT TRUE)
  OR EXISTS (SELECT 1 FROM app.owner_group_to_ask(g.line_channel_id,g.group_hash,p_version) a WHERE a.needed) THEN RETURN v; END IF;
 -- What was named has to be one of the group's own homes, whoever says so.
 v_homes:=CASE WHEN p_units IS NULL THEN v_all ELSE ARRAY(SELECT DISTINCT u.property_id FROM public.units u WHERE u.org_id=g.org_id AND u.id=ANY(p_units) AND u.property_id=ANY(v_all) ORDER BY 1) END;
 IF v_homes='{}' THEN RETURN '{"kind":"nowhere"}'; END IF;
 IF p_question='repair' THEN RETURN app.owner_group_repairs(g.org_id,v_homes,cardinality(v_all)>1,p_units,p_rooms,p_one,p_kind); END IF;
 v_sums:=p_amounts IS TRUE AND app.owner_group_amounts_on(g.org_id);
 IF p_question='report' THEN
  SELECT coalesce(jsonb_agg(DISTINCT x.said),'[]'::jsonb),count(*) INTO v_rows,n FROM (SELECT app.owner_group_report(g.org_id,l.contact_id,v_month,v_today,v_all,v_sums) AS said FROM app.owner_group_linked(g.id) l
    WHERE EXISTS (SELECT 1 FROM public.property_owners po WHERE po.org_id=g.org_id AND po.owner_contact_id=l.contact_id AND po.property_id=ANY(v_homes) AND po.effective_from<=v_today AND (po.effective_to IS NULL OR po.effective_to>v_today))) x;
  IF n=0 OR v_rows @> '[{"state":"button"}]' THEN RETURN v; END IF;
  -- Several owners whose reports stand differently: the asker says which home.
  IF jsonb_array_length(v_rows)>1 THEN RETURN jsonb_build_object('kind','which_report','month',to_char(v_month,'YYYY-MM')); END IF;
  -- The sum is one owner's.
  RETURN jsonb_build_object('kind','report','month',to_char(v_month,'YYYY-MM'))||CASE WHEN n=1 THEN v_rows->0 ELSE (v_rows->0)-'sum'-'currency' END;
 END IF;
 SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('name',CASE WHEN cardinality(v_all)>1 THEN p.name||' ' ELSE '' END||u.label||coalesce(' '||r.label,''),'state',m.state,'day',m.day,'today',CASE WHEN m.day=m.today THEN true END,'billed',CASE WHEN m.billed THEN true END,
   'rest',CASE WHEN v_sums THEN m.rest_minor::text END,'currency',CASE WHEN v_sums THEN m.currency END)) ORDER BY p.name,p.id,u.label,r.label),'[]'::jsonb),count(*) INTO v_rows,n
  FROM app.owner_space_month(g.org_id,v_homes,ARRAY[v_month]) m JOIN public.properties p ON p.id=m.property_id JOIN public.units u ON u.id=m.unit_id LEFT JOIN public.rooms r ON r.id=m.room_id
  WHERE p_units IS NULL OR EXISTS (SELECT 1 FROM ROWS FROM (unnest(p_units),unnest(p_rooms)) AS q(unit,room) WHERE q.unit=m.unit_id AND q.room IS NOT DISTINCT FROM m.room_id);
 IF n=0 THEN RETURN CASE WHEN p_units IS NULL THEN v ELSE '{"kind":"nowhere"}'::jsonb END; END IF;
 IF p_one IS TRUE AND n>1 THEN RETURN '{"kind":"which"}'; END IF;
 RETURN jsonb_build_object('kind','rooms','month',to_char(v_month,'YYYY-MM'),'rooms',v_rows);
END $$;

-- The answer to one question, counted. Everything is checked again from the start: time has passed since the message was read. NULL = say nothing.
-- The same question about the same rooms isn't answered twice within ten minutes, unless the answer has changed. One that is just on its way counts for a minute.
CREATE FUNCTION app.owner_group_reply(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[],p_question text,p_month date,p_units uuid[],p_rooms uuid[],p_one boolean,p_kind text,p_amounts boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE h jsonb:=app.owner_group_heard(p_channel,p_group_hash,p_identity_hash,p_at,p_version,p_policies); g app.owner_groups; v_facts jsonb; v_about text; v_said text; v_id uuid;
BEGIN
 IF h->>'do' IS DISTINCT FROM 'read' OR p_question IS NULL OR p_question NOT IN ('report','paid','repair') THEN RETURN NULL; END IF;
 -- app.owner_group_heard holds the group's row, so two questions are answered one after the other.
 SELECT x.* INTO g FROM app.owner_groups x WHERE x.id=(h->>'groupId')::uuid;
 v_facts:=app.owner_group_facts(g.id,p_version,p_question,p_month,p_units,p_rooms,p_one,p_kind,p_amounts);
 IF v_facts IS NULL THEN RETURN NULL; END IF;
 v_about:=md5(jsonb_build_array(p_question,p_month,p_units,p_rooms,p_one,p_kind)::text); v_said:=md5(v_facts::text);
 IF EXISTS (SELECT 1 FROM app.owner_group_answers a WHERE a.group_id=g.id AND a.question=p_question AND a.about=v_about AND a.said=v_said
   AND (a.accepted_at>clock_timestamp()-interval '10 minutes' OR (a.accepted_at IS NULL AND a.created_at>clock_timestamp()-interval '1 minute'))) THEN RETURN NULL; END IF;
 INSERT INTO app.owner_group_days AS d (group_id,day,answer_count) SELECT g.id,(now() AT TIME ZONE o.timezone)::date,1 FROM public.organizations o WHERE o.id=g.org_id
  ON CONFLICT (group_id,day) DO UPDATE SET answer_count=d.answer_count+1 WHERE d.answer_count<30;
 IF NOT FOUND THEN RETURN NULL; END IF;
 INSERT INTO app.owner_group_answers(group_id,question,about,said) VALUES(g.id,p_question,v_about,v_said) RETURNING id INTO v_id;
 RETURN jsonb_build_object('id',v_id,'orgId',g.org_id,'facts',v_facts);
END $$;

-- Asked right before the reply goes to LINE: would the same be said now? False = nothing is sent.
CREATE FUNCTION app.owner_group_reply_holds(p_answer uuid,p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[],p_question text,p_month date,p_units uuid[],p_rooms uuid[],p_one boolean,p_kind text,p_amounts boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE h jsonb:=app.owner_group_heard(p_channel,p_group_hash,p_identity_hash,p_at,p_version,p_policies);
BEGIN
 IF h->>'do' IS DISTINCT FROM 'read' THEN RETURN false; END IF;
 RETURN EXISTS (SELECT 1 FROM app.owner_group_answers a WHERE a.id=p_answer AND a.accepted_at IS NULL AND a.group_id=(h->>'groupId')::uuid
  AND a.said=md5(app.owner_group_facts(a.group_id,p_version,p_question,p_month,p_units,p_rooms,p_one,p_kind,p_amounts)::text));
END $$;

REVOKE ALL ON FUNCTION app.owner_group_amounts_on(uuid), app.owner_space_long(uuid), app.owner_space_month(uuid,uuid[],date[]), app.owner_space_repairs(uuid,uuid[]), app.owner_report_shown(uuid), app.owner_group_report(uuid,uuid,date,date,uuid[],boolean), app.owner_group_places(uuid),
 app.owner_group_repairs(uuid,uuid[],boolean,uuid[],uuid[],boolean,text), app.owner_group_facts(uuid,text,text,date,uuid[],uuid[],boolean,text,boolean), app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_reply_holds(uuid,uuid,text,text,timestamptz,text,text[],text,date,uuid[],uuid[],boolean,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_space_month(uuid,uuid[],date[]), app.owner_space_repairs(uuid,uuid[]), app.owner_group_places(uuid), app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_reply_holds(uuid,uuid,text,text,timestamptz,text,text[],text,date,uuid[],uuid[],boolean,text,boolean) TO service_role;
COMMIT;
