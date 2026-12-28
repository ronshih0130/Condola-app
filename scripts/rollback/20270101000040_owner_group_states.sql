-- Back to the version before. Put the previous app version back first: the new one calls these functions. Nothing is lost but the hashes of the last answers.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DROP FUNCTION app.owner_group_reply_holds(uuid,uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_facts(uuid,text,text,date,date,boolean,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_repairs(uuid,uuid[],boolean,uuid[],uuid[],boolean,text,uuid[],date,date),
 app.owner_group_places(uuid),
 app.owner_group_report(uuid,uuid,date,date,uuid[],boolean),
 app.owner_report_shown(uuid),
 app.owner_space_month(uuid,uuid[],date[]),
 app.owner_space_repairs(uuid,uuid[],uuid[]),
 app.owner_space_bills(uuid,uuid,date),
 app.owner_space_long(uuid),
 app.owner_group_amounts_on(uuid);
ALTER TABLE app.owner_group_answers DROP COLUMN about, DROP COLUMN said;
COMMIT;
