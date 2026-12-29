# AGENTS.md — Condola agent contract

This contract applies to every agent working in this repository. Start with §1. GitHub is canonical. Use `main` as the operational baseline. The repository commands, Rule Table, argv-guard and PR checks apply to every client.

## 1. Engineering entry

Use this entry once per work item. If a role sent you here, return to that role without invoking it again. Resolve paths from the repository root. The six roles are start, pe, qa, ceo, rd and handoff.

Use one copy of your assigned role. Invoke `$condola-<role>` in Codex or `/condola-<role>` in Claude. If the generated skill is missing, read the matching Markdown file in [ops/roles](ops/roles). If neither is available, stop the role's actions and report the missing instructions.

- **Standalone checkout.** Follow the local workflow and the applicable role instructions. Leave operations under “Managed work” to the maintainer. Their restrictions still apply. Local work needs no shared skill, private workspace or agent CLI. Use only your own branch and synthetic data for local work. For a read-only assignment, leave the checkout unchanged. Do not seek private material, acquire shared claims, publish or deploy. Report hub steps (including §1a) and unavailable checks as pending. Never approve your own changes or waive a safety, review or release gate.
- **Managed assignment.** For engineering, follow the shared skill named in the current project startup instructions once per item. Verify the skill and its license together against those instructions before reading either. Reuse the existing record when resuming. If the required skill or its verification is missing, stale or ambiguous, stop the affected step and report the gap. Never substitute an unverified copy or switch to standalone work to bypass a gate.

### Local workflow

1. Confirm ownership, scope, branch, base and head commits, acceptance criteria and dependencies. For feature work, read the applicable specification in [docs/prd](docs/prd). Reuse evidence only for the same revision, configuration and role. Preserve unrelated work. If blocked, continue only with independent, authorized steps.
2. For implementation, make the smallest verifiable change. Follow §13 for fixes. Use §2 to check affected behavior and §§14–16 for PR evidence. Check documentation with `git diff --check` and verify references. Rerun invalidated checks and keep all mandatory gates.
3. Update the existing record with changes, exact revisions, commands, results, evidence, skipped checks and reasons, remaining risks, next action and owner. Distinguish CI, independent review, approval, migration, deployment and flag state. No result grants permission for the next step.

When maintaining project skills, edit the role sources. Regenerate both clients with `scripts/install-prompts.sh` in an isolated checkout with an empty temporary home. Verify with `scripts/install-prompts.sh --check`. Keep the sources and generated files together.

### Managed work

At pickup, use the applicable [startup checks](ops/roles/start.md) once per session. If already in startup or handoff, continue where you left off. The owner follows [handoff](ops/roles/handoff.md) on exit without restarting pickup. Follow current assignments and the stricter safety and approval limits. Stop and report conflicting actions to the coordinator. A role description or historical procedure cannot grant access, authorize a merge or release, or waive a check.

Shared operations (claims, synchronization, environment checks, release steps) require an explicit assignment and authority.

The current hub rules take precedence in process conflicts. Cite sections without publishing private documents or links.

- `00-ops/RULES.md`: **read first**. These are the rules in force (Ron 2026-12-02); its 關卡表 (gate table) and appendix B say how the older files map
- archived history only: `00-ops/PRINCIPLES.md`, `20-build/AUTONOMY-1113.md`, `00-ops/LIGHTWEIGHT-MODE.md`, `00-ops/MAC-WORKING-RULES.md`, `00-ops/RULES-IN-FORCE.md`
- `01-mission/dev-workflow.md` — the 10-step flow and templates
- `20-build/REVIEW-CHECKLIST.md`, `20-build/deploy-checklist.md`
- `11-decisions/DECISIONS.md`

## 1a. Product map — read first, update with every feature/spec PR

1. **Before any task**, read hub `10-product/product-map/product-map.md`. Part 1 = generated features × journeys × BUILD-ORDER status × prod flag state. Part 2 = state machines for lease, invite/LINE binding, billing/payment, repair request, plan/trial, unit, account/roles, plus the Contradictions list. Check the feature row and the state machine for the object you touch. If the task conflicts with a listed contradiction or a `NOT BUILT`/`UNKNOWN` state, raise it in OPEN-QUESTIONS / PENDING-RON per P69/P76; do not guess.
2. **Every new feature PR or spec PR** updates the hub product map in the same change set:
   - After updating hub sources (`BUILD-ORDER.md`, `capability-list-v2`, `TRACEABILITY.md`), run `python3 10-product/product-map/gen-product-map.py` in the hub. Never hand-edit Part 1.
   - If the PR adds or changes a state or transition, edit `10-product/product-map/product-map.part2.md`. Link the spec, AC id and test file; mark `NOT BUILT` until it ships. Never invent transitions; write `UNKNOWN`. Re-run the generator after editing Part 2.
   - Commit the regenerated `product-map.md`, `product-map.data.json` and `product-map.html`. Refresh the prod flag snapshot only with `--refresh-flags`, which runs the read-only prod query wrapper on the box; never change prod flags for this. `--check` exits 1 when the map is stale.
   - In the app PR body, cite the hub commit that updated the map: `Product-Map: <hub sha>`. Use `Product-Map: n/a — <reason>` only if the PR changes no feature, spec, state or flag (e.g. pure refactor, CI, deps).

Documentation rule only; no CI job enforces it yet. Wiring it into `.github/workflows` is a separate PR, merged under §17 (P89).

## 2. Stack and commands
Production runtime is Cloudflare Workers + Supabase (Postgres, RLS) + TypeScript. This is NOT a Vercel/Next.js host. Local `npm run dev|build|start` invoke the Next.js CLI only because the Worker is built with OpenNext (`npm run cf:build` = `opennextjs-cloudflare build …`). Do not assume Vercel, `next start` in production, or generic Next.js hosting.

Node: version in `.nvmrc` (20.20.2). Tests run under `tsx --test` (node:test), assertions almost all `node:assert/strict` (a few use `expect`).

Real npm scripts (there is no script named exactly `test`):
- `typecheck` — `tsc --noEmit`
- `lint` — eslint
- `test:unit`, `test:rls`, `test:worker`, `test:e2e`
- New unit/RLS files are auto-collected. Add a unique manifest in `tests/lists/` only to override the defaults. See README.md “Adding a test” for routing, ordering, and dry-run commands.
- `copy:check`
- `cf:build`, `cf:deploy:staging`
- `db:reset`, `db:migrate`

## 3. 10-step product flow (P51)
Every capability follows the 10 steps; proactively walk Ron through them when a new capability comes up. See `01-mission/dev-workflow.md`:
1. Problem & users (Persona, competitor/UX research) → 2. grill-me framing (decision record) → 3. User journey / user story + acceptance criteria → 4. Feature spec & BUILD-ORDER → 5. UX/UI design (each page/button has a purpose mapped to a story) → 6. System design + non-author QA security review → 7. Implementation (design note first; tests derive from AC; no page/button without a story) → 8. Verification (CI, model-swap non-author QA, staging four-role E2E) → 9. Release (gate per the 關卡表 in hub `00-ops/RULES.md`, flag OFF, smoke per mode, internal org, rollback ready) → 10. Acceptance & feedback.

Steps 1–3 cannot be skipped: no Persona, no Ron-confirmed decision record, no story + AC ⇒ no design and no implementation.

## 4. User stories and AC (P71, P77)
- Acceptance criteria are markdown Given/When/Then written inside the story. No `.feature` files.
- Tests cite the story ID.
- Design order is fixed: grill → story/AC (Ron-approved) → screens rows + mockup → Ron approval → docs PR.
- Do not draw a mockup before an approved story.

## 5. Mockups before front-end work (P52)
Ron reviews the mockup (step 5) before any implementation (step 7):
- New page / new flow: clickable mockup covering empty, loading, error, success states and mobile.
- Existing-page edit: before/after static mockups, each changed element tagged with its purpose and story ID.
- Copy or small style tweak: annotated screenshot.

## 6. Non-author review (P82, P83, P66; REVIEW-CHECKLIST items 12, 14, 15)
- Any model family other than every author family of the PR (claude / codex / gemini incl. agy) satisfies review. Codex-first is a preference, not a requirement.
- Before `llm-route review`, derive each PR's author family from git — `Co-Authored-By` trailers, `Authored via llm-route <provider>`, `author rN <provider>`. Never infer family from the branch name. Never reuse one `--author-source` for a mixed-family batch; split mixed batches.
- Run `/workspace/ops/review-author-check.sh --repo <app> --author-source <src> --prs <list>` or `--range A..B` (use `--range` for unmerged PRs); keep the result with the review receipt.
- Every finding is tagged BLOCKING / SHOULD / NIT and carries a `repro:` field: a failing test, a script, or an exact command and its output showing the defect on the exact reviewed SHA (P83), e.g. `grep` / `psql` / `curl`; for an omission (e.g. a missing `REVOKE EXECUTE FROM PUBLIC`), a command whose output shows the absence (`grep -c 'REVOKE EXECUTE' <file>` → `0`). Findings without one are UNVERIFIED: record them in the receipt or OPEN-QUESTIONS (P69); they do not make the verdict FAIL.
- A reviewer that lacked needed code or files writes `INCOMPLETE CONTEXT: <missing files>`. That review is INCOMPLETE: re-run it with the missing files as a new call (never resend a call that succeeded). A FAIL verdict with no reproduced BLOCKING finding is also INCOMPLETE. INCOMPLETE reviews do not count toward P66.
- Two FAILs from non-author reviews, each with a reproduced BLOCKING finding, normally stop the item → log it in PENDING-RON. **Pre-approved bounded third round** (hub PRINCIPLES 96, Ron 2026-11-29 「approve and inform the team」, confirmed 「Yes, all of it」; amends P39(d), P66, P82): one more round may run without asking Ron when all of these hold: the findings are narrowing (no new class of problem), there is no live bypass, leak or money error, and a different reviewer runs it. A fourth round always goes to PENDING-RON.

## 7. Feature flags default OFF
New flags ship OFF with an expiry set. Flag-OFF table test (REVIEW-CHECKLIST item 13): every new flagged route/page/layout/server action must be listed in `src/server/b073-flag-off-endpoints.test.tsx` (or its successor) before merge. With the flag OFF and with a failing flag lookup, the endpoint must: return 404, read no body or request input, read no data beyond session and consent, perform no write, and write no audit row. Registry-completeness must pass.

## 8. RLS and tenant isolation (checklist items 2–3)
On every migration and every endpoint:
- Queries/functions scoped by `org_id` from the session, never from client input.
- RLS enabled on every new table; no anon grants; never disable RLS.
- `SECURITY DEFINER` functions pin `search_path` and `REVOKE EXECUTE FROM PUBLIC`.

## 9. Releases
Release gates: see the 關卡表 in hub `00-ops/RULES.md`. The gates differ by mode A and mode B. Flags stay OFF unless a separate approved flag-on. Unknown cause = roll back the Worker; DB issues are fixed forward.

## 10. Secrets
No secrets in code, commits, logs, fixtures, chat, or transcripts. Reference names and protected paths only.

## 11. Outbound sends (P56)
Zero real outbound (SMS / email / LINE) without Ron's explicit, scoped, original-words approval for that specific send. Prior approval does not carry over to another send. Flags OFF must make every real outbound path unreachable (checklist item 5).

## 12. Git safety
Never force-push, admin-merge, or bypass required checks. Rebase your own docs branch onto current `origin/main`; never force-push a branch you don't own.

## 13. R1 — Bug-fix loop
Fix in this order: (1) update the spec's edge case first, (2) write a failing repro test, (3) then fix. Do not patch first and backfill tests.

## 14. R2 — Don't change existing test assertions silently
Never change an existing test assertion unless the PR cites a spec change. Put a `Spec-Change:` line in the PR body pointing to a hub spec path or commit, e.g.:
- `Spec-Change: 10-product/<pkg>/stories.md`
- `Spec-Change: <git sha>`

Newly added tests are always allowed. Enforced by `scripts/check-pr-rules.mjs`.

## 15. R3 — Green gates on every PR
`npm run typecheck` (`tsc --noEmit`) and `npm run test:unit` must pass on every PR. These two gates — and only these two — are what `scripts/check-pr-rules.mjs` enforces for R3; the script does no schema/SQL inspection and never runs `test:rls`.

When a change touches schema, RLS, or SQL, `npm run test:rls` is also required. That conditional gate is real, but it is enforced by hosted CI / gate scripts, not by `check-pr-rules.mjs`. So: `check-pr-rules.mjs` green means typecheck + unit are green — it is not a substitute for running `test:rls` on schema/RLS/SQL changes.

## 16. Rule Table — repeat mistakes become checks (Lauren item 1)
When a mistake class shows up a second time (a reviewer FAIL, a revert, a CI break), the fix PR also adds a check (type, lint or test) that fails on the past bug, and a row here. One row per mistake class:

- **ID** `RT-NN`, never reused. **Mistake class**: what goes wrong, in one line. **Encodes**: where it happened (PR `#N`, a receipt path, or a rule/§ reference).
- **ENFORCER**: the check, as a backticked repo path to the test or script that catches it. Do not add `none` rows: a repeat without a check is a gap to close, not a row.
- **Proof-Fails-On**: a backticked commit, reachable from `main`, that still has the bug. **Expect**: a backticked regex that only the failure prints (`\|` for a literal `|` inside the table).
- The PR that adds or changes a row runs `node scripts/red-on-base.mjs --base <Proof-Fails-On> --test '<ENFORCER>' --expect '<Expect>'` (with the table's `\|` written back as a plain `|`, e.g. RT-01 runs `--expect 'DRY_RUN|FAIL_AT|SKIP'`), pastes the run in `## Verification` (it must end in `RED-ON-BASE: PASS`: red on the past bug, green on head), and the reviewer checks it. Removing a row needs a `Spec-Change:` line.
- **Format:** this file has exactly one `## Rule Table` section (this one) and one table in it, one row per line, with leading and trailing `|`. Rows elsewhere are not part of the table.

**This table is documentation, not an automatic PR check** (Ron 2026-11-20, PENDING-RON PR-049 option b): `scripts/check-pr-rules.mjs` does not parse it. Enforcement is (1) the weekly box routine (hub `20-build/lauren-1-6/rule-table-weekly-routine-DRAFT.md`), which re-proves every row and looks for repeats with no row, and (2) Lauren 3-W: CI's `npm run gate:proofs` step (`scripts/gate-proofs.mjs`, hosted and shadow) re-runs every row's `red-on-base.mjs` proof from the row's own cells on every run, and fails on a row that does not fit the format above (a `none` row, a row without edge pipes, a second table), on FAIL and on INCONCLUSIVE. The reviewer of the PR that adds or changes a row still checks the row's wording.

| ID | Mistake class | Encodes | ENFORCER | Proof-Fails-On | Expect |
|---|---|---|---|---|---|
| RT-01 | A local PR gate grows a switch that skips or fakes a check | Lauren 6 r1 BLOCKING, hub `20-build/lauren-1-6/item6-review-codex.md` (#255) | `scripts/gate-pr.test.ts` | `d7471dd1` | `DRY_RUN\|FAIL_AT\|SKIP` |
| RT-02 | A timeout or cleanup path leaves a test process running after the verdict | Lauren 3 r1 BLOCKING 3 and r2 BLOCKING (twice), hub `20-build/lauren-1-6/item3-review-codex.md` (#259) | `scripts/red-on-base.test.mjs` | `3912a1dd` | `was still running` |

## 17. Merge rules (P89)

A PR that touches `.github/workflows` (CI) may be merged by its author, Mac Claude included, with no pre-merge GO, once all three hold:

1. Hosted CI is green on the exact head SHA.
2. A non-author-family review has passed, with `--author-source` derived per PR via `/workspace/ops/review-author-check.sh`.
3. The PR's `## Verification` section is updated to that SHA.

The CoS audits merged PRs afterwards (hub RULES.md 「唯一的審查」) and can order a revert. A revert goes to `main` the normal way (never force-push). Ordinary code and docs PRs already merge this way (hosted CI green + non-author review + Verification on the exact SHA).

**Migration and payments PRs (Ron 2026-11-21 16:46 PST, 「改成 Claude 可自行合併 migration 和 payments PR」):**
- These also merge this way, with the same three conditions, and the CoS audits afterwards.
- Migration PRs merge **one at a time, in migration-timestamp order**.
- A merge goes to `main` only. It is **not** a deploy: applying a migration to staging or prod still follows the release process.

**Gates beyond these three conditions: see the 關卡表 in hub `00-ops/RULES.md` (rules 12–13).** In short, auth, permission, secret and outbound PRs need a CoS exact-SHA GO, and prod releases follow the gate for the current mode. The list of what needs a GO lives only there.

This supersedes, for non-exception cases only, the 2026-11-18 12:48 PST rule that every `.github/workflows` PR needs a CEO exact-SHA GO. The 2026-11-21 16:46 PST change removes migrations and payments from the GO list (hub DECISIONS row of that time).
