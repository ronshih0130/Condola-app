# PLT-55 regression edge cases

Executor correction, 2026-11-24, per Ron's fresh-database findings.

- B-120 never inserts or changes legacy center events (`b120_event_id IS NULL`) or their recipients. Its dispatch and acceptance bells carry their own event and recipient IDs, with replay deduplication on those IDs.
- With `handoff_notifications_v3` OFF or effective brand 3.0 absent, B-120 emits no center rows. Existing legacy center behavior remains unchanged. Previously admitted bells remain available when outbound is disabled.
- Payment confirmation fixtures must supply an open invoice balance covering the payment; a fully paid seeded lease has no available balance.
- The repair-decision fixture must roll back its pricing flag together with its expired-trial override, so the final dispatch observes an active, authorized member. All scope, custom-role, suspension, pause, and exactly-one-delivery assertions remain enforced.

Regression coverage: `src/server/b120-handoff.test.ts`, `src/server/b120-handoff.integration.test.ts`, and the unchanged `src/server/b064-notification-landing.integration.test.tsx`.
