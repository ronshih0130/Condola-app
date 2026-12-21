-- B-042b 新增物件 (MGT-80-AC3, Q6 「房型不強制」): a room created without a chosen 房型 stores 'unspecified'
-- (Ron, OQ-B042-08, hub DECISIONS.md:546; supersedes the 'other' default proposed at B-042-design.md:310).
-- Additive only: older app builds never write the value, and every reader shows it as 未設定.
-- PostgreSQL refuses to use an enum value in the transaction that added it, so nothing in this file uses it
-- (same pattern as 20261026100000_country_room_door.sql and 20261121230000_b117_payment_status_values.sql).
-- No default, backfill, constraint, grant, policy or flag change: rooms.room_type keeps DEFAULT 'suite'.
ALTER TYPE public.room_type ADD VALUE IF NOT EXISTS 'unspecified';
