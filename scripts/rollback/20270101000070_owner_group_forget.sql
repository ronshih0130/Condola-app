-- Back to the version before. Put the previous app version back first: the new one calls this function. What it has deleted was only the note that LINE said no; LINE is asked again.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DROP FUNCTION app.owner_group_forget();
COMMIT;
