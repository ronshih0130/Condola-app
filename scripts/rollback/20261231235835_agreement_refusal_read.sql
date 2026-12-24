-- MGT-146-AC2 undo: the repair page no longer reads why a time couldn't be saved. Run as migration owner. The app may stay: without
-- this function it shows the form as before, and the save still refuses.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DROP FUNCTION app.b088_staff_agreement_refusal(uuid,uuid,text,uuid,boolean,uuid);
COMMIT;
