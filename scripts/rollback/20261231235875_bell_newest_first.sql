-- PLT-43-AC9 undo: the oldest entry stands first in 通知 again, a hundred a page, and an owner's list asks for the time zone at every entry.
-- Run as migration owner. The app may stay: it hands the place of the next page back unread. No entry and no read mark is touched.
-- A place made in the new order says "below this one", which the old order can't follow. It starts at the oldest entry instead, so
-- nothing is left out. Places live for 15 minutes.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

LOCK TABLE app.b028_center_cursors,app.b064_center_cursors IN ACCESS EXCLUSIVE MODE;

DO $undo$
DECLARE f constant regprocedure:='app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)'::regprocedure;
 p record; body text:=pg_get_functiondef(f);
BEGIN
 FOR p IN SELECT times,becomes AS was,was AS becomes FROM (VALUES
   (1,'v_esign boolean:=false;','v_esign boolean:=false; v_zone text;'),
   (1,' v_esign:=app.b001s3_bell_enabled(p_org);',' v_esign:=app.b001s3_bell_enabled(p_org);
 IF p_persona=''owner'' THEN
  SELECT o.timezone INTO v_zone FROM public.organizations o WHERE o.id=p_org AND EXISTS(SELECT 1 FROM pg_timezone_names zn WHERE zn.name=o.timezone);
 END IF;'),
   -- Once in the loop and twice in the owner's re-check after the last lock.
   (3,'EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone)','o.timezone=v_zone')
  ) AS x(times,was,becomes) LOOP
  IF length(body)-length(replace(body,p.was,''))<>p.times*length(p.was) THEN
   RAISE EXCEPTION 'bell owner zone undo: % changed',f USING ERRCODE='23514'; END IF;
  body:=replace(body,p.was,p.becomes);
 END LOOP;
 EXECUTE body;
END $undo$;

DO $undo$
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
  FOR p IN SELECT becomes AS was,was AS becomes FROM (VALUES
    ('SELECT cur.after_time,cur.after_id INTO v_after_time,v_after_id',
     'SELECT CASE WHEN cur.newest_first THEN cur.after_time END,CASE WHEN cur.newest_first THEN cur.after_id END INTO v_after_time,v_after_id'),
    ('(e.occurred_at,ent.id)>(v_after_time,v_after_id)','(e.occurred_at,ent.id)<(v_after_time,v_after_id)'),
    ('ORDER BY e.occurred_at,ent.id LIMIT '||f.most,'ORDER BY e.occurred_at DESC,ent.id DESC LIMIT '||f.most),
    (f.keep,f.keeps)
   ) AS y(was,becomes) WHERE was IS NOT NULL LOOP
   IF length(body)-length(replace(body,p.was,''))<>length(p.was) THEN
    RAISE EXCEPTION 'bell newest first undo: % changed',f.sig USING ERRCODE='23514'; END IF;
   body:=replace(body,p.was,p.becomes);
  END LOOP;
  EXECUTE body;
 END LOOP;
END $undo$;


UPDATE app.b028_center_cursors SET after_time='-infinity' WHERE newest_first;
UPDATE app.b064_center_cursors SET after_time='-infinity' WHERE newest_first;
ALTER TABLE app.b028_center_cursors DROP COLUMN newest_first;
ALTER TABLE app.b064_center_cursors DROP COLUMN newest_first;
COMMIT;
