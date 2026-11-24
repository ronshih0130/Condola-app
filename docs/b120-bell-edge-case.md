# PLT-55 amendments 5/6: vendor assignment bell

Given an effective v3 organization with `notification_center_v2` enabled in both
organization flags and the platform allowlist, an assigned vendor contact, and a
live, approved `case_collaboration` job, inserting the job must commit the
`dispatch_assigned` handoff event and its `vendor_job_assigned` center recipient.
The source trigger must not silently lose them through a PL/pgSQL row-variable /
table-alias collision in the bell producer.

When the tenant subsequently accepts the proposed time with
`handoff_notifications_v3` OFF, the existing assignment bell and new
`vendor_time_confirmed` bell must both remain, with no outbound delivery.

Regression: `src/server/b120-handoff.integration.test.ts`, amendments 5/6.
The immediate dispatch-event assertion identifies a swallowed producer failure;
the existing joined center-recipient assertions remain unchanged.
