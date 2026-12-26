-- Undo of 20261231235900: the function follows the calling statement's setting again. No data, no right and no text of it changes.
BEGIN;
ALTER FUNCTION app.b011_income_parts(uuid,uuid) RESET enable_nestloop;
COMMIT;
