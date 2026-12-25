-- The newest entry stands first in 通知, and 「下一頁」 leads to older ones (PLT-43-AC9), for the tenant, the owner, staff and the vendor.
-- Until now the oldest stood first, a hundred a page: from the 101st entry on, a new one was only behind 「下一頁」.
--
-- Turn the order and the place where the next page starts together. The order is the time of the entry, then its id, both downwards;
-- the next page starts below the last one that was looked at. An entry that arrives between two pages is newer, so it moves nothing.
--
-- During the release somebody can hold a page whose 「下一頁」 was made in the old order. Its place says "after the oldest hundred", which
-- the new order can't follow: it would lead to entries they have already seen and leave out all newer ones. So a place now says in which
-- order it was made (newest_first), and an old one starts at the newest entry. Every entry can be reached from there. Places live for
-- 15 minutes, and the app hands them back unread. The 4.0 page puts a list that fits on one page in order by itself, so it shows the newest
-- first before and after this migration; every other page shows the entries as they come.
-- Undo: scripts/rollback/20261231235875_bell_newest_first.sql
--
-- Changed functions: app.b028_center_session (app.b064_center_session lists through it), app.b064_center_vendor_account,
-- app.b028_center_vendor and app.b026_center_vendor (the vendor's link). Each piece has to be found exactly once, or nothing is applied.
-- Signatures, owner, grants and settings stay. Opening one entry and marking it as read use none of these pieces;
-- for an owner they do use the second part.
--
-- Second part, speed only: for a repair or a signing, an owner's list asked the database's list of all time zones whether it knows the
-- company's zone, once in the loop and again in the re-check, for every entry. That list is built anew each time it is asked. The zone belongs to the
-- company, one call lists one company, and the company's row stays locked from the start of the call to its end, so it is asked once,
-- before the first entry. A zone the database doesn't know, or an empty one, stays NULL and matches nothing: those entries stay out, as before.
-- A tenant's and a staff member's list never uses the zone and doesn't ask for it.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

ALTER TABLE app.b028_center_cursors ADD COLUMN newest_first boolean NOT NULL DEFAULT false;
ALTER TABLE app.b064_center_cursors ADD COLUMN newest_first boolean NOT NULL DEFAULT false;

DO $patch$
DECLARE f record; p record; body text;
BEGIN
 FOR f IN SELECT * FROM (VALUES
   ('app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)',500,
    'app.b028_center_cursors(org_id,actor_id,session_id,persona,after_time,after_id) VALUES(p_org,v_actor,p_session,p_persona,v_last_time,v_last_id)',
    'app.b028_center_cursors(org_id,actor_id,session_id,persona,after_time,after_id,newest_first) VALUES(p_org,v_actor,p_session,p_persona,v_last_time,v_last_id,true)'),
   ('app.b064_center_vendor_account(text,uuid,uuid,uuid)',500,
    'app.b064_center_cursors(org_id,actor_id,session_id,after_time,after_id) VALUES(p_org,ctx.actor_id,ctx.session_id,v_last_time,v_last_id)',
    'app.b064_center_cursors(org_id,actor_id,session_id,after_time,after_id,newest_first) VALUES(p_org,ctx.actor_id,ctx.session_id,v_last_time,v_last_id,true)'),
   ('app.b028_center_vendor(text,uuid,uuid)',500,
    'app.b028_center_cursors(org_id,job_id,after_time,after_id) VALUES(ctx.org_id,ctx.job_id,v_last_time,v_last_id)',
    'app.b028_center_cursors(org_id,job_id,after_time,after_id,newest_first) VALUES(ctx.org_id,ctx.job_id,v_last_time,v_last_id,true)'),
   -- A finished repair has one page and makes no place for a next one.
   ('app.b026_center_vendor(text,uuid,uuid)',100,NULL,NULL)
  ) AS x(sig,most,keep,keeps) LOOP
  body:=pg_get_functiondef(f.sig::regprocedure);
  FOR p IN SELECT * FROM (VALUES
    ('SELECT cur.after_time,cur.after_id INTO v_after_time,v_after_id',
     'SELECT CASE WHEN cur.newest_first THEN cur.after_time END,CASE WHEN cur.newest_first THEN cur.after_id END INTO v_after_time,v_after_id'),
    ('(e.occurred_at,ent.id)>(v_after_time,v_after_id)','(e.occurred_at,ent.id)<(v_after_time,v_after_id)'),
    ('ORDER BY e.occurred_at,ent.id LIMIT '||f.most,'ORDER BY e.occurred_at DESC,ent.id DESC LIMIT '||f.most),
    (f.keep,f.keeps)
   ) AS y(was,becomes) WHERE was IS NOT NULL LOOP
   IF length(body)-length(replace(body,p.was,''))<>length(p.was) THEN
    RAISE EXCEPTION 'bell newest first: % changed',f.sig USING ERRCODE='23514'; END IF;
   body:=replace(body,p.was,p.becomes);
  END LOOP;
  EXECUTE body;
 END LOOP;
END $patch$;

DO $zone$
DECLARE f constant regprocedure:='app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)'::regprocedure;
 p record; body text:=pg_get_functiondef(f);
BEGIN
 FOR p IN SELECT * FROM (VALUES
   (1,'v_esign boolean:=false;','v_esign boolean:=false; v_zone text;'),
   (1,' v_esign:=app.b001s3_bell_enabled(p_org);',' v_esign:=app.b001s3_bell_enabled(p_org);
 IF p_persona=''owner'' THEN
  SELECT o.timezone INTO v_zone FROM public.organizations o WHERE o.id=p_org AND EXISTS(SELECT 1 FROM pg_timezone_names zn WHERE zn.name=o.timezone);
 END IF;'),
   -- Once in the loop and twice in the owner's re-check after the last lock.
   (3,'EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone)','o.timezone=v_zone')
  ) AS x(times,was,becomes) LOOP
  IF length(body)-length(replace(body,p.was,''))<>p.times*length(p.was) THEN
   RAISE EXCEPTION 'bell owner zone: % changed',f USING ERRCODE='23514'; END IF;
  body:=replace(body,p.was,p.becomes);
 END LOOP;
 EXECUTE body;
END $zone$;
COMMIT;
