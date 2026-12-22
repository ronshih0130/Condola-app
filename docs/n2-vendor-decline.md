# N2 · Manager repair handoff

MGT-150-AC1/AC3, MGT-149-AC5, MGT-116 and MGT-112. This extends the Q-M2 proxy case in
`20-build/specs/BRAND-3.0-batch3b-repairs-spec.md` §3 to a vendor's own decline.

Given a dispatchable ticket with an active, unrevoked job, when the effective B105 decision
for that organization, ticket and job is a direct decline, use its recorded decision time
for the approximate wait. Keep the proxy supersession clock and fallback rule unchanged.
Keep B105, dispatch, owner, cost, terminal and action gates. With no estimate, approvals
off gives R6 and approvals on gives R8-blocked. Dispatch off suppresses the marker.

Then the manager's ticket, Today, daily-ops list and drawer show the decline without its
reason. An actionable decline belongs in 待派工, with the existing vendor dispatch form.
Keep the stored status, internal assignment restrictions and maintenance projection unchanged.
Ignore revoked or replaced jobs, including a replacement accepted by the same vendor.
B105 rejects a conflicting accept on the same job. A rejected attempt leaves the notice in place.

If the decline read fails or exceeds its time bound, the list and drawer log it and render as they did before; repairs are never hidden.
