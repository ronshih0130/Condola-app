# Privacy F consent retention deployment

Apply `20261231170000_privacy_f_consent_retention.sql` during low traffic. The foreign key replacement briefly takes an `ACCESS EXCLUSIVE` lock on `auth.users`, which can queue logins. The migration sets `lock_timeout` to `5s` for lock acquisition.

After both Privacy F migrations are applied on staging, record the ID and payload of a consent row belonging to a throwaway synthetic auth user. Delete that user, then look up the consent by its original row ID. Confirm the row still exists, `user_id` is `NULL`, and every other field matches the recorded payload.
