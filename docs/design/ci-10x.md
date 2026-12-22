# Condola CI and the 10× delivery target

**Decision brief · 2026-12-19 PT · offline design only**

Historical measurement and code baseline: app `3e3d46c7ba84fe460956ff7d57f67eab8e49a512`. Item 0 adds the subsequent hosted Linux result at `d6108123`. Product-Map: n/a — CI analysis, no feature, state, flag or spec change (AGENTS.md:15–24).

**Batch the expensive proof first.** A clean 33-PR train occupies the Mac for about **11.23 hours** if each update triggers another median green PR job. Budget **0.76 hours** for one full integration wave plus ordered landing at the planning rates below, about **14.8×** on that specific path. The one PG17-labelled green Mac job took 18.7 minutes. The historical sample has **no green Linux workflow**. Item 0 adds a successful hosted PG17 run in 19.2 minutes from push, supporting the single-wave approach. Measure repeated integration waves before promising the schedule. A train with fresh PR review, conflicts, required individual migrations or a missed approval window has a different clock (section 7).

**Optimize runner utilization after a benchmark.** The successful Mac jobs spent **65.1%** of runner time in RLS. The two traces spent **5.4–5.5 seconds** applying schema and seed, then **748–769 seconds** running RLS. Rebalance the Mac shards now (routine planner changes). Linux rebalancing requires CI-workflow GO (item 0). The conditional PR target is **about 8.2 minutes** including dispatch and reporting, with two concurrent PRs at Mac-equivalent performance. The new hosted Linux lane is the measured starting point, with shard 1 carrying the PR gate on its critical path (item 0, sections 1–5). This is a throughput plan, with no measured 10× improvement in individual PR latency.

[Linux lane](#item-0--linux-lane-done) · [Function-redefinition guard](#function-redefinition-guard) · [Measurements](#1-measured-baseline) · [Failures](#2-why-runs-cancel-or-fail) · [Database](#3-what-the-database-work-actually-costs) · [Shards](#4-schedule-by-time-and-dependencies) · [Capacity](#5-runner-capacity) · [PR safety](#6-pr-impact-selection-without-a-coverage-escape) · [Train](#7-one-integration-result-and-the-merge-train) · [Conflicts](#8-stop-generating-avoidable-conflicts) · [Unit files](#appendix-a-slowest-30-unit-files) · [RLS files](#appendix-b-slowest-30-rls-files)

## Execution order

Savings are separate counterfactuals. A train-day assumes the requested 33 ready PRs. Ordinary-day estimates use 9.23 Mac triggers and 6.15 PR triggers per day (section 5). Runner hours, summed developer wait and serial train wall time are different quantities. Do not add rows. CI-workflow GO refers to exact-SHA approval of a protected CI change. Routine describes the implementation category for script or test changes outside the protected paths. Existing merge, migration, security and review gates apply.

| Rank | Action and decision | Hours saved per day and basis | Risk and gate |
|---|---|---|---|
| 0 | Hosted Linux lane completed (item 0). | **19.2 min** from push on the measured head, versus **47–62 min per shard** on the previous Spot lane. | **CI-workflow GO category · done** |
| 1 | Rehearse a frozen, ordered integration head with one full PG17 validation per batch. Land through a protected integration PR where eligible (section 7). | **10.47 wall hours** on a train-day, 11.23 − 0.76. Zero credited before an approved landing path exists. | High, stale base or an unsafe intermediate tree. **CI-workflow change → exact-SHA GO** |
| 1a | Block unintended function/view redefinitions against current main before RLS on each merge-gate lane (Function-redefinition guard). | One extra schema apply per validating lane on migration PRs, budget **1–2 min**. Avoids repeated integration failures and silent behavior loss. | High value, small overhead. **routine** for standalone script and fixtures before activation. **CI-workflow change → exact-SHA GO** for lane wiring, protected paths and receipt enforcement |
| 2 | Feed measured weights into the existing three-way Mac planner, preserve the shared group, record per-file timings (section 4). | **0.60 runner h** at (758 − 522) × 9.23 / 3600 before overhead. | Low to medium, same coverage. **routine** for planner data and unprotected diagnostics. **CI-workflow GO** for timing spans in protected lane scripts |
| 3 | Fix Worker stalls and isolate heavy local proofs (section 2). | **0–0.58 runner h** exposed, 13,595 failed-job seconds / 6.504 days / 3600. Actual avoidable retries unknown. | Medium, genuine Worker defects must still fail. **routine** for fixtures and diagnostics. An isolated Worker job is a **CI-workflow change → exact-SHA GO** |
| 4 | Benchmark separate machines, then overlap intact PR gate, build/Worker and four DB jobs (sections 4–5). | **1.83 elapsed h** across daily triggers at (1202 − 490) × 9.23 / 3600 versus current jobs. Includes rank 2. Queue exposure separately totals 27,412 / 3600 / 6.504 = **1.17 h/day** in observed Mac jobs, only partly recoverable. | Medium to high, runner capacity and platform parity. **CI-workflow change → exact-SHA GO** |
| 5 | Select impacted suites conservatively after shadow comparison (section 6). | Up to **1.98 DB runner h** if all PRs hit the minimum safe set, (1566.06 − 405.41) × 6.15 / 3600. Only **0.025 wall h** across PRs versus four balanced jobs, before other bottlenecks. | High, false negatives. **CI-workflow change → exact-SHA GO** |
| 6 | Remove remaining central list edits, keep independent approvals (section 8). | **0 h credited**. The exports contain no conflict-resolution durations. Track avoided rebuilds × 20.43 min / 60. | Medium, accidental self-approval. **routine** for derivation and tests only |
| 7 | Defer a squashed CI snapshot (section 3). | **≤0.016 runner h** on the current Mac at 6 s × 9.23 / 3600 even for a free restore. | High drift risk for little benefit. **routine** for offline experiments only |

Changes to workflows, CI scripts covered by the veto, required checks or the status writer are **CI-workflow change → exact-SHA GO** (`scripts/merge-gate.mjs:13–36`). A planner-only adjustment, diagnostic fix or standalone guard prototype can use the routine path when it leaves the protected CI surface intact. Refer to hub `00-ops/RULES.md` for approval requirements. All items below are design proposals except item 0.

## Item 0 — Linux lane (done)

PR #561, head `d6108123`, moved the default Linux lane from self-hosted Spot runners to GitHub-hosted `ubuntu-24.04` with six parallel `test:rls` shards on disposable PG17. At that head the measured RLS durations were:

| Shard | RLS time (min) |
|---|---:|
| 1 | 5.5 |
| 2 | 13.4 |
| 3 | 10.2 |
| 4 | 11.3 |
| 5 | 6.9 |
| 6 | 9.5 |

Shard 1 took **18.8 min including the PR gate**. The whole Linux run took **19.2 min from push**, compared with **47–62 min per shard** on the old self-hosted Spot lane. These are the supplied single-head measurements for #561. The historical exports and planning estimates in sections 1–5 retain their original cohorts. The next optimization is to rebalance measured shard weights and investigate the shard 1 critical path. Linux planner changes to protected `scripts/ci-shard-rls.mjs` need CI-workflow GO.

The merge gate already accepts **Mac green OR both Linux compatibility shards green** on the same head, subject to its existing failure veto and CI-change approval check. At `d6108123`, `.github/workflows/ci-shadow-linux.yml` runs six actual shards and two compatibility jobs named `check (shard 1/2)` and `check (shard 2/2)`. Both jobs require the entire six-shard matrix to pass. This preserves the existing `scripts/merge-gate.mjs` inventory and requires all six actual shards for a Linux green.

The 2026-12-22 eight-machine change expands the hosted matrix and gate inventory to eight shards, retaining both `/2` compatibility jobs and the same RLS suite. The six-shard observations in this brief remain historical. Nightly retains its separate six-shard schedule. The PR matrix cuts the ordered RLS list by measured time (`ci/rls-timings.json`, rebuilt with `scripts/ci-rls-timings.mjs`) and counts what each machine spends elsewhere. Machine 1 runs the unit tests and copy check. Machine 2 runs typecheck, lint, PR rules, function privileges, proofs, build and Worker test.

**Phase 1 edge cases (#578).** A failure, cancellation or timeout on the latest attempt of the Mac job, either compatibility job or any real Linux shard vetoes both lanes immediately. Otherwise Mac alone can pass with Linux disabled or running, and both compatibility jobs from one run can pass without Mac. With neither lane green the status stays pending. Completion events reconcile both lanes. Only active Linux shards warrant polling, every 90 seconds for up to 30 minutes, even after Mac passes. An API outage leaves the status unchanged.

The CI approval check covers `ci/**`, the PR rules, test runner, selector, nightly and merge-gate scripts. Shadow selection escalates changes to session, cookie, authorization and consent guards even when a test imports them. Shadow uploads have a five-minute timeout on the full CI lanes. The selector uses pinned actions and skips PR edits. Test-list segment markers require `--keep-going`.

The merge gate's PR-open status initializer had an observed `pull_request_target` `startup_failure`. Its cause is unconfirmed. The trusted `workflow_run` path still posts the status on the tested head. The required status, exact-head matching and lane failure checks remain mandatory.

**Gate classification:** completed CI-workflow change. Future changes to the hosted Linux workflow or its compatibility/status logic need exact-SHA CI-workflow GO.

## Function-redefinition guard

**New, high-value, cheap.** During the December 19 integration build, two stale migration definitions silently lost behavior from predecessor changes.

- The payment-rejected migration's preflight fingerprint was broken by a later switch-gates migration that used a stale function body.
- The fixed-templates migration replaced delivery/context functions and dropped English, payment-rejected and visit behavior.

A successful `CREATE OR REPLACE FUNCTION` can erase another migration's changes even when the SQL applies cleanly. A preflight hash can expose a stale predecessor, but migrations without a hash need their own protection. Check the resulting database definitions against the definitions actually present before each migration.

### Candidate identity and base freshness

On **both merge-gate lanes**, pin the current trusted `main` tip (base B) and the exact PR head (H). The candidate is the tree produced by merging H into B. Compare B's schema with that merged tree's schema, including all newly landed main migrations in the base replay. A three-dot diff against the branch's fork point is insufficient for this comparison.

- Mac checks out the PR merge commit. Use it only if its parents are the pinned B and H and B is still current main. Otherwise require a fresh integration run. The ordinary hosted `ci.yml` merge checkout can still supply its existing PR gate evidence.
- Linux at `d6108123` checks out H directly (the event base SHA supplies the rules gate's base). Before the schema guard runs, construct the B + H merge in a disposable scratch worktree from the trusted current main ref and pinned H. Keep the regular exact-head jobs' checkout intact. A conflict, unavailable ref or inability to produce the merged tree fails closed and requires reconciliation and a fresh run. This makes a stale function body that overwrites a migration landed on main after the PR branched fail on Linux for the same reason it fails on Mac.

Bind the guard verdict to B, H, the merged candidate tree hash, migration bytes, toolchain and reviewed PR metadata. Recheck current main and H before accepting the receipt. The baseline merge gate selects jobs by head SHA and does not establish their base freshness. Its proposed trusted receipt check must require a successful guard on the current B for whichever lane supplies green, including a verified no-migration receipt when applicable. Verify strict branch protection (up-to-date base required at merge) and the fresh integration run before enabling this gate, so a main advance between status publication and merge cannot authorize an upstream-stale candidate. A changed base, head, candidate tree or reviewed metadata invalidates the receipt and requires a fresh run. Missing, skipped or stale evidence blocks merge.

### Comparison and failure rule

1. Verify the committed migration prefix in B is byte-identical and append-only in the merged candidate, and identify the exact added migration suffix in canonical timestamp order, with timestamps above B's maximum. Verify that stub and other replay inputs are unchanged for the incremental replay. Apply B's stub and ordered migrations once to a fresh disposable PostgreSQL database on the same major and settings as the lane, with the same role defaults and extensions. Use synthetic seed data only if the migration harness needs it. A failed base replay, missing inputs, SQL errors and catalog extraction failures block the gate.
2. During the ordered replay of B, inventory migration-managed routines and views from the catalog after the stub and after every successful migration, including the final snapshot immediately before applying the suffix. Include definitions in any schema targeted by the migrations. Extract routines with `pg_get_functiondef(oid)` for `pg_proc.prokind IN ('f','p','w')`. Skip aggregates (`prokind = 'a'`) in definition extraction and record their identities separately in the receipt. Include the complete routine header in the comparison, including SECURITY DEFINER, SET search_path, volatility, STRICT and LEAKPROOF. Capture the effective SECURITY DEFINER/INVOKER mode from `pg_proc.prosecdef` (including the default INVOKER mode) and the normalized configured search_path from `pg_proc.proconfig` (preserving path order and identifiers, including an unset value), so omitted header text cannot hide a change. Match routines by schema, name and canonical input argument type identities (resolve `pg_proc.proargtypes` to schema-qualified types, with `pg_get_function_identity_arguments` for display), including zero-argument functions and overloads. Argument names, return types and defaults are definition content. Extract views (including materialized views) with `pg_get_viewdef(oid, false)` and separately capture `pg_class.reloptions` as a sorted option-name/value map, including `security_invoker`, `security_barrier` and `check_option`. Match views by schema and name. Use consistent search path and formatting settings. OIDs are local to a database and are unsuitable as keys.
3. Alongside definitions capture effective routine ACLs from `pg_proc.proacl` and view ACLs from `pg_class.relacl`, expanding NULL to the appropriate default ACL with `acldefault`. Retain the raw ACL values for diagnostics and canonicalize the expanded ACL entries by role name (including PUBLIC), grantor, privilege and grant option, independent of OID and ACL array order. A drop/recreate can restore default PUBLIC EXECUTE or lose explicit grants while preserving the body. Inventory counts of `pg_trigger` and `pg_policy` rows per schema-qualified migration-managed table, keyed via `tgrelid` and `polrelid`, including zero counts. Retain the trigger and policy names for diagnostics so a CASCADE drop that decreases either count can be attributed to the removed dependent objects.
4. Apply each added migration in order to the same scratch database, fail on any SQL error, and capture the catalog after each successful migration. Inventory all migration-managed definitions, options, ACLs and trigger/policy counts at each boundary, including effects of dynamic SQL or CASCADE. Use catalog snapshots as the source of changed identities, with unchanged system and extension objects outside the comparison. Compare B with the final candidate and compare each changed object with its immediate predecessor. The incremental comparison catches losses in functions introduced or extended by an earlier migration within the same integration batch. Retain attribution for each base-to-final loss to the migration that caused it, including duplicate occurrences. New objects become the baseline for later migrations.
5. Normalize definitions into SQL-aware token sequences within logical statements, branch headers/bodies and comma-separated list elements. Remove insignificant whitespace, blank lines and genuine comments (including nested block comments). Preserve token boundaries and syntax-sensitive whitespace, including adjacent SQL string literals separated by a newline. Process SQL/PLpgSQL routine bodies using their language lexical rules inside the outer body delimiters. Preserve string contents, quoted identifiers, nested dollar-quoted literals, operators, predicates and meaningful tokens. Split lists at grammatical separators, retaining each element's tokens as a comparison unit. Represent list separators separately from the elements. Appending a SELECT target or RETURNS TABLE field must leave the preceding element's normalized tokens identical even when deparsing adds a trailing comma or changes line wrapping. Match units within stable enclosing statement, branch and clause roles, independent of physical line number or the length of an enclosing list. Count repeated units within those scopes. Keep unnormalized definitions for an ordered readable diff. Unknown languages or unparseable definitions require explicit review and fail the automated comparison.

   During B's replay, retain a removal history keyed by canonical object identity. Compare each migration's resulting catalog with its immediate predecessor and record each decrease in scoped normalized unit counts (including statements, branch headers/bodies and list elements), removed or replaced routine header attributes (including SECURITY DEFINER/INVOKER and search_path), removed or replaced view option name/value pairs and removed or replaced effective ACL entries (including revoked grants and reduced grant options). Each record contains the removing migration's exact filename, the item removed and its before/after count or value. Preserve history across DROP and recreation of the same identity, recording all removed items when an identity disappears. For repeated units, track the occurrence levels removed (a decrease from three to two records the third occurrence). Retain every removal event and mark which removed items or occurrence levels remain absent at B. A subsequent main migration restoring an item closes the corresponding outstanding removal, and a later removal records its own filename. Collect historical removals without treating already-landed changes as candidate failures. Missing or incomplete base removal history fails the guard.
6. **FAIL if any normalized predecessor unit is missing or has a reduced occurrence count**, or if an existing routine/view ACL changes or either trigger/policy count decreases, absent a specific reviewed declaration covering that exact change. Compare view options independently of definition text. For a surviving or recreated view, any dropped reloption or changed existing option value fails the guard, including loss of an explicit `security_invoker`, `security_barrier` or `check_option`, even when the view query is unchanged. Report newly added options for review. Apply these comparisons at each migration boundary and from B to the final candidate. **FAIL if any candidate redefinition restores an outstanding item from B's removal history**, even if it preserves every predecessor unit. Check newly introduced units and increased occurrence counts against the recorded removed levels, restored header values (including either security mode and search_path), view option name/value pairs and effective ACL entries at each candidate migration boundary and from B to the final candidate. A restoration requires a specific matching reviewed `Redefines:` line naming the removing migration's filename, as defined below. A declaration for restoration must also satisfy the predecessor comparisons above. Additions preserving predecessor units and metadata pass if they introduce no undeclared restoration. A drop and recreate with the same signature compares against the last existing definition and metadata even if the OID changes or the object is temporarily absent across migrations. A permanent drop or signature change is a loss of the old identity and requires a specific declaration for that identity. Treat disappearance of a table with triggers or policies as a reduction to zero and report it separately from the routine/view drop.
7. Report the migration filename, qualified object identity, predecessor and candidate definition hashes, missing normalized units, before/after diff, option changes, ACL deltas and reduced trigger/policy counts. For each restoration report the restored item (including its count or value), the exact filename of the main migration that removed it, the candidate migration that restored it and any matching declaration. Include every newly introduced signature sharing an existing routine's schema and name at any compared boundary as an overload report. Emit the exact-base/head/candidate receipt with inspected object counts, aggregate inventory, additions, declared changes and the verdict. Missing or incomplete comparisons fail.

### Intentional changes and preflight fingerprints

Use a PR-body declaration for each intended removal, restoration or metadata change eligible for declaration:

```text
Redefines: <schema.function> — <reason>
Redefines: app.example(uuid, text) — Replace obsolete branch with the specified implementation.
Redefines: app.example_view — Remove obsolete projection.
Redefines: table app.example_table — Remove the obsolete example_trigger.
Redefines: app.example(uuid, text) — Removed-by: 20261219090000_remove_example_branch.sql — Restore the ELSIF use_legacy THEN RETURN legacy_result branch for supported legacy callers.
```

For overloaded functions require the exact signature. Omit the argument list only when the schema-qualified name identifies a unique routine or view. Use the explicit table form for trigger/policy count reductions and identify the intended removed trigger or policy. A valid declaration names one exact object, describes the intended change, and is tied to the reviewed base/head and migration diff. When one PR redefines the same object in multiple migrations, the reason must identify which change is intended. Require a separate declaration for each object and each affected table. A routine declaration cannot cover CASCADE losses on dependent tables. Reject empty reasons, ambiguous names, wildcards and unmatched declarations. The verifier reports all losses and ACL changes even when the declaration allows the change. Reviewers must confirm that the reason covers the actual removed behavior or intentional grant change under the existing review, security and migration gates. Loss or replacement of an existing option on a surviving or recreated view remains a hard failure. For a restoration, require a `Redefines: <exact object> — Removed-by: <removing migration filename> — <restored item and reason>` line for each affected object and removing migration, with the exact restored units, attributes or grant changes and their intended restoration identified. Validate the filename against B's removal history and tie the declaration to the restoring candidate migration. A generic addition reason, a filename for another migration or a declaration covering only a different item cannot authorize a restoration. Report restorations even when declared and subject them to the existing review, security and migration gates.

Editing `Redefines:` in a PR body invalidates the metadata-bound receipt. Current Mac/Linux PR triggers omit `edited`, so manually rerun the validating lane including the guard and fan-in after any such edit. The PR-context reader retrieves the current body on rerun. Require the trusted merge check to validate the current body digest against the guard receipt before accepting green and revalidate it at merge admission. Rerun the complete relevant guard path, including any stale failing lane whose verdict still blocks merge. An earlier result on the same head with a different body cannot authorize the merge.

Whitespace-only, comment-only and line-wrap changes should pass after normalization. Refactoring a predicate, renaming an identifier, changing a return field, deleting dead code or consolidating a branch can remove normalized units even when behavior is equivalent. Situations like these use the same reasoned declaration. Reordering preserved units, adding an early-exit branch or introducing an overload (ambiguity or default-argument capture) can change behavior while preserving the old content. Equal trigger/policy counts also permit changed definitions or replacement by different objects. Aggregates are outside the routine-definition comparison. Keep full RLS, regression tests, the independent `scripts/check-function-privileges.sh` audit and non-author review. Review new overload signatures and the other semantic risks explicitly.

Existing preflight fingerprints remain mandatory and use their original catalog representation, including exact `prosrc` hashes where specified. Apply migrations without rewriting, bypassing or rebasing those fingerprints automatically. A preflight failure stops execution independently of any `Redefines:` declaration. Resolve a stale fingerprint by inspecting the actual predecessor, reconciling the function body with all behavior it must retain, and updating the fingerprint to that reviewed predecessor. The normalized comparison is independent of the preflight hash and also covers migrations with no preflight.

### Gate placement and cost

- Add `scripts/check-function-redefinitions.mjs` as a separate required step in the Mac shadow workflow and one Linux shard lane, before that lane's RLS execution. Pass the pinned current-main base, head, merged candidate and PR body as in the candidate contract above. A verified empty migration suffix with unchanged replay inputs is a successful no-op receipt. If replay inputs change, replay both committed trees with the respective inputs and verify the same catalog comparisons and migration attribution. Any unresolved comparison blocks the guard. Use the lane's pinned PG binaries (Mac `PG16_BIN`, Linux `CONDOLA_CI_PG_BIN`), its own disposable local PG cluster, and existing DB safety and teardown conventions. Missing binaries or incomplete evaluation on a required lane fail closed. Hosted `ci.yml` uses a PG service container without guaranteed server binaries for `initdb`. It and the local/box `npm run gate:pr` need no local PG binaries for the guard. Developers can invoke the separate guard explicitly with a disposable PG installation and pinned context. The existing `gate:pr` step list remains intact. Any future assertion changes to `scripts/gate-pr.test.ts` require R2 `Spec-Change:`.
- Run the same check on the integration branch candidate, from the frozen pre-batch main SHA through every migration in applied timestamp order, using the integration PR context or an explicit pinned integration manifest. Associate each changed migration with its exact member PR and body at the reviewed head. A declaration from one member must never authorize another member's stale overwrite. Verify each changed definition against the actual immediate predecessor in the combined sequence as well as the batch base/final result, accounting for each approved removal at its owning migration. Invalidate the receipt if the base, candidate, member order, migration bytes or relevant PR body changes. This makes the entire check independent of whether green individual PRs were based on mutually stale bodies.
- Budget **one extra schema apply per migration PR or integration candidate per validating lane, about 1–2 min** including scratch setup, catalog extraction, comparisons and cleanup. The suffix is applied incrementally to that same database. Snapshot reads between migrations require no extra base replays. The estimate must be measured on both lanes. A Mac and Linux run together incur two replays in aggregate. Linux executes it on exactly one hosted shard. Placing the guard on Linux shard 1 would add approximately **0.5–2 min to its critical-path wall** (18.8 min of the measured 19.2 min run). Put it on the least-loaded shard by measured total job wall, likely outside shard 1 (shard 5 has the shortest RLS time among the other shards at 6.9 min). Confirm the placement with identical-candidate timings and measure whether the extra step fits its available slack. Both Linux compatibility jobs must still require the complete hosted matrix and the guard receipt to pass.
- **Trust boundary and gate classification:** the current `scripts/merge-gate.mjs` `isCI`/`LANE_SCRIPTS` list omits the proposed guard and `scripts/gate-pr.sh`. This permits a PR to weaken an unprotected check while seeking green on the routine path. Add `scripts/check-function-redefinitions.mjs` and `scripts/gate-pr.sh` to `LANE_SCRIPTS` so subsequent edits to either are GO-required. The standalone guard and fixtures can be developed on the routine path before enforcement. Land the protection before or atomically with mandatory activation. Lane wiring and placement, the protected-list change, and trusted base/metadata receipt enforcement are **CI-workflow changes → exact-SHA GO**. Integration must pass this check regardless of the lane selected for merge evidence.

### Acceptance before enabling the guard

Use disposable fixtures and the following regression cases. Verify red with a stale replacement and green with the reconciled predecessor-preserving body, plus the positive and negative controls. Reproduce both December 19 failure classes on each merge-gate lane and record the repeated-mistake check and red-on-base evidence under AGENTS.md §16 when implementing the guard.

| Case | Expected |
|---|---|
| Additive function statements, appended SELECT target or RETURNS TABLE field, formatting/comment-only or re-wrapped definition, with no historical item restored | PASS, including when a former last list item gains a comma |
| New independent overload | PASS with new signature reported for call-resolution review |
| Missing base branch or view expression, removal of one repeated normalized unit, stale overload only | FAIL with exact identity and missing content |
| Replace a view with identical query and omitted `security_invoker`, `security_barrier` or `check_option`, or change an existing option value | FAIL with the option delta, even if `pg_get_viewdef` matches |
| Drop and recreate a function/view with unchanged definition, options, effective ACL and dependent counts | PASS despite new OID |
| Drop and recreate with identical body but reset grant (including restored PUBLIC EXECUTE), or routine header loses SECURITY DEFINER or SET search_path | FAIL with exact ACL/header delta absent a matching reviewed declaration |
| DROP … CASCADE removes a dependent trigger or policy | FAIL on the affected table's reduced count absent a separate matching reviewed table declaration |
| Catalog includes an aggregate (`prokind = 'a'`) | PASS for unchanged supported objects. Record the aggregate identity and skip its definition extraction |
| Drop and recreate with a missing branch, permanent drop, signature change | FAIL absent a matching declaration |
| Intended removal with specific matching PR-body reason | PASS with removal receipt, subject to normal review |
| Unrelated, ambiguous, malformed or missing reason | FAIL |
| Stale preflight fingerprint, even with a declaration | FAIL at migration apply |
| Two individually valid additions on stale bases; later integration migration removes the earlier branch | FAIL against actual predecessor, then PASS after both behaviors are preserved |
| December 19 stale-body reproduction: PR branched before M2 lands on main, then M3 overwrites M2's branch with the old body and its own addition | FAIL on Mac merge checkout **and** Linux scratch merge of current main + exact PR head; PASS on both after retaining M2 and M3 behavior |
| M2 on main deletes a branch or removes SECURITY DEFINER after the PR branches. The stale PR replacement body restores it without a matching `Redefines:` line naming M2 (also test restored search_path, view option and revoked grant) | FAIL on both Mac and Linux lanes, reporting M2's exact migration filename and the restored item. An unrelated or wrong-filename declaration also fails. PASS after preserving M2's removal, or with an exact reviewed restoration declaration if all other checks pass |
| Main advances, PR body is edited on the same head, or guard receipt is absent/skipped | Previous receipt ineligible for merge. Require fresh matching successful guard evidence |

## 1. Measured baseline

### Source key and method

All data references below resolve within the historical timing export directory. Run and job JSONs are single-line files. A run ID in a job or failure table means `jobs-<runid>.json:1` and its parent in the named run file. Values derived from a cohort inherit the source and filter in this key. All durations are seconds unless specified. Targets, the 33-PR scenario, the requested shard counts and one integration PG17 run per batch come from the Dec 19 brief. Other forward-looking budgets are explicit assumptions.

| Key | Exact source and extraction |
|---|---|
| M, L | `runs-416549513.json:1`, `runs-436215029.json:1` respectively. Use `workflow_runs[]`, latest recorded state per id. Each has 60 rows. Do not extrapolate from API `total_count`. |
| J | Glob `jobs-*.json:1`, join `jobs[]` to M/L on run ID and check attempt. 75 files, 50 Mac jobs and 50 Linux jobs from 25 runs. Of these, 48 Mac and 8 Linux jobs have a runner name and a terminal result. Remaining records are 36 unassigned Linux cancellations and 8 unfinished jobs across the lanes. Ten M and 35 L runs lack job exports. |
| G, P | G = 33 successful Mac jobs in J. P = its 22 pull_request jobs. One Mac start step says PG17 (`50467274688`), 32 say PG16. Historical runs include different heads and job definitions. |
| A, B, U | `log-50553341997.txt` (M head `76790120`), `log-50553686218.txt` (`128cba13`), `unit-local-e.raw`. A/B are successful PR jobs of 1130/1114 s in J. U is a separate local cross-check. Line references use one-based raw lines with log prefixes retained. |
| Y, Z | `.github/workflows/ci-shadow.yml`, `.github/workflows/ci-shadow-linux.yml` at the app ref above. File paths otherwise refer to the app. |

Parse UTC timestamps, subtract before rounding. For sorted observations interpolate at zero-based index `(n−1) × p` between neighboring values. Pairs are **p50 / p90**. Compute every distribution directly, never sum percentiles to reconstruct a measured job. Exclude open records from elapsed times. A zero can reflect whole-second timestamp resolution. Missing, skipped and unfinished steps have no duration sample.

### Workflow clocks

M spans 2026-12-13 12:01:49 to Dec 20 00:07:32 UTC. L starts Dec 13 13:04:49 UTC and ends at the same creation timestamp. The run API's `run_started_at` is a dispatch clock. It can precede runner assignment and can be reset by a rerun. `updated_at` is the final-state proxy. Use the job table for queue and occupied time.

| M/L filter | n | created → run_started | run_started → updated | created → updated |
|---|---:|---:|---:|---:|
| M completed | 58 | 0 / 441.4 | 1550.5 / 3200.5 | 1673.5 / 3736 |
| M success | 40 | 0 / 462.4 | 1459 / 3165.5 | 1735.5 / 3429.7 |
| M failure | 15 | 0 / 505.4 | 1803 / 4081.4 | 1803 / 4889.2 |
| M cancelled | 3 | 0 / 0 | 871 / 1151.8 | 871 / 1151.8 |
| M PR, attempt 1, completed | 30 | 0 / 0 | 1550.5 / 3203.8 | 1550.5 / 3203.8 |
| L completed | 57 | 0 / 0 | 6 / 2262.2 | 6 / 2262.2 |
| L excluding skipped, completed | 23 | 0 / 0 | 1520 / 4735.6 | 1520 / 4735.6 |
| L failure | 4 | 0 / 0 | 3581 / 5323.7 | 3581 / 5323.7 |
| L cancelled | 19 | 0 / 0 | 1189 / 2882.8 | 1189 / 2882.8 |
| L skipped | 34 | 0 / 0 | 1 / 7.7 | 1 / 7.7 |

All 40 M PR runs, including retries and cancellations, took **29.32 / 65.07 min** from creation to final update (1759 / 3904.3 s). The 30 completed first-attempt-only PRs above give **25.84 / 53.40 min**, conditioned on no later attempt. The first verdict of rerun heads is unavailable. M has 10 run IDs with attempts >1, 12 extra attempts in total and 5 eventual greens among those IDs. For example `49656261016` has 270,026 s between creation and attempt 3, whose job queued only 3 s. In this historical export L has no retries and no green run. M has 2 open runs and L has 3. The exports are snapshots taken at slightly different times.

### Job clocks and step attribution

Queue = job `started_at − created_at`. Execution = `completed_at − started_at`. End to end = job `completed_at − created_at`. Require a named runner, completed timestamps and a terminal conclusion. For multi-job runs the occupied span is first job start to last finish, without summing parallel jobs. From workflow attempt start to first assigned job, then occupied span, M gives 4.5 / 1845.9 then 1216 / 1838 (48), L gives 808.5 / 2178.1 then 2345.5 / 3485.4 (4).

| J cohort | n | Queue | Execution | End to end |
|---|---:|---:|---:|---:|
| Mac all assigned | 48 | 3 / 1844.9 | 1216 / 1838 | 1652.5 / 3056.4 |
| Mac successful G | 33 | 3 / 1546 | 1202 / 1744.8 | 1478 / 2823.6 |
| Mac successful PR P | 22 | 3 / 1143 | 1225.5 / 1900.1 | 1596 / 2265.2 |
| Mac failed | 14 | 3 / 2761.5 | 1565 / 1842 | 1819 / 4257.7 |
| Linux all assigned | 8 | 822.5 / 2508.7 | 1661 / 3142.5 | 3019.5 / 5225.6 |
| Linux shard 1 | 4 | 819.5 / 2177.8 | 2318 / 2872.5 | 3125 / 5050.3 |
| Linux shard 2 | 4 | 826 / 2186.2 | 1481 / 3069.8 | 2855 / 4817.6 |

**How fast can a developer get an early signal today?** On P, subtract job start from PR gate completion for **262 / 338.4 s**. From job creation the same checkpoint takes **318 / 1397 s** (5.30 / 23.28 min). Through proofs, including queue, it takes **375.5 / 1435.9 s**. A separate early result for typecheck, lint, rules and unit would help at the median. Queueing alone makes it insufficient at the tail. These checkpoints exclude RLS and the Worker and cannot clear a merge.

**Step seconds.** Subtract step start from finish for each successful occurrence. M column uses G to show the green path. L columns use all completed assigned jobs, including successful steps before failure. Parentheses give n for L and exceptions for G. Dashes mean no green timing. J steps have no creation time, so no independent step queue is observable. Y:93–518,521–645,651–691 and Z:69–185,245–286 locate the commands.

| Step | Mac G | Linux 1 | Linux 2 |
|---|---:|---:|---:|
| Set up job | 2 / 3 | 1 / 1.7 (4) | 1 / 1 (4) |
| Pre-job cleanup | 0 / 1 | — | — |
| Validate label | — | 0 / 0 (4) | 0 / 0 (4) |
| Checkout | 4 / 5.8 | 5.5 / 6.7 (4) | 5.5 / 6.7 (4) |
| Disk guard, read pins (each) | 0 / 0 | — | — |
| Preinstalled tools | 1 / 1 | 0 / 0 (4) | 0 / 0.7 (4) |
| Assert Node 20 and npm | 0 / 1 | — | — |
| Synthetic material | 0 / 0 | 0 / 0 (4) | 0 / 0 (4) |
| npm ci | 8 / 29.8 | 79.5 / 88.2 (4) | 75 / 86 (4) |
| PDF tools separately | 0 / 1 | — | — |
| PR context | 1 / 1 | 0.5 / 1 (4) | — |
| **PR gate** | **237 / 295.4** | **965 / 965.8 (3)** | — |
| Copy | 2 / 3 | 9 / 9 (3) | — |
| Start PG16 | 1 / 1 (32) | — | — |
| Start PG17 | 0 / 0 (1) | 1 / 1 (3) | 1.5 / 2 (4) |
| Schema and seed | 6 / 8.6 | 19 / 20.6 (3) | 16 / 19 (4) |
| Function privileges | 2 / 3 | 10 / 10 (3) | — |
| Proofs | 35 / 59 | 37 / 44.2 (3) | — |
| Clone clusters | 1 / 2 | — | — |
| **RLS** | **786 / 1076.6** | **1351.5 / 1364.7 (2)** | **—** |
| Select and assert Node 22 (each) | 0 / 0 | — | — |
| CF build | 71 / 133.2 | 345.5 / 354.7 (2) | — |
| Worker | 31 / 92 | 16.5 / 16.9 (2) | — |
| Post-job cleanup or stop PG | 6 / 7 | 0.5 / 0.9 (2) | 1 / 1 (2) |
| Post checkout | 0 / 0.8 | 1 / 1 (2) | 1 / 1 (2) |
| Complete job | 1 / 2 | 0 / 0 (2) | 0 / 0 (2) |

Timeout diagnostic upload recorded 0 / 0 in 2 failed Mac jobs (J, Y:507–516). Mac E2E Node selection, browser install and E2E have no successful sample (Y:670–687). Of **42,925 G job seconds**, sum of RLS steps = 27,950 (65.1%), PR gate 8185 (19.1%), build 2667 (6.2%), proofs 1384 (3.2%), Worker 1184 (2.8%), apply 224 (0.5%) and cloning 38 (0.1%). Remaining time includes other steps and gaps.

A:1385–1466,37606 and B:1386–1467,37602 split PR gate by adjacent `== gate:pr` timestamps through the unit PASS line. Typecheck took 21.33/18.45 s, lint 20.56/18.21, rule check 0.09/0.05 and unit **184.63/175.09** (in A/B order). Chunk walls were 57, 9, 0, 22, 96 and 51, 8, 0, 19, 96 s respectively (A:26756,28078,28518,35097,37604–37606 and B:26752,28074,28514,35093,37600–37602). Chunk 5 has only 30 files and runs serially. U:29538,31098,31605,39139,42045–42047 gives 53, 7, 0, 22, 103 s and 491 files versus 488 in each CI trace. U has three additional paths and different skips, so it stays out of CI weights.

**Other workflows are unmeasured.** `.github/workflows/ci.yml:3–13,28–38,74–120` defines hosted Ubuntu, PG16, unsplit RLS, build and Worker, with optional E2E. `merge-check.yml:4–36,76–87` in that directory is informational, `merge-gate.yml:3–34,38–62` writes status from trusted main and `pg17-synthetic-rehearsal.yml:8–12,30–33,49–88` is a manual backup rehearsal. No run files cover those jobs. Their activation, duration and runner minutes cannot be inferred from M/L.

## 2. Why runs cancel or fail

### Historical Linux 19-minute cancellation

M has 3 cancellations in 60 triggers (5.0%, 3/58 = 5.2% of completed runs). L has **19/60 = 31.7%** (19/57 = 33.3% of completed runs, 19/23 = 82.6% of completed non-skips). L's median cancellation is 1189 s, or **19.82 min**. Filtering to its 15 cancelled PR runs gives 1158 / 2264.8 s, a **19.30 min** median. Its 34 skipped runs are separate. Z:29–48 gates normal jobs on the lane variable, event and repo, and allows explicit proof dispatch. Historical variable values are absent.

* **Strongest explanation — unserved overflow was withdrawn.** In all 18 exported cancelled L runs both jobs have runner ID 0, empty runner name and no steps. Apparent starts at creation do not represent execution. Match L cancellations to M by full head SHA and event, then subtract M `updated_at` from L `updated_at`. **15/19** fall 6–40 seconds after Mac completion, including Mac failures. Example L `50553342062` lasted 1153 s and ended 19 s after M `50553341997`. The timing is consistent with withdrawal of queued overflow after a matching Mac run ends. No cancellation-actor audit evidence is available. For `49158831578`, timing matches but jobs are missing.
* **Other four.** L `50550427141` ended 2 s after the newer same-branch PR trigger `50551208292`. L `50548840602` ended after 95 s, before the Mac's later attempt, `50456108123` ended 1598 s after its Mac and `49433488317` was a 10,041 s proof dispatch. The latter three remain unattributed. Z:22–24 supersedes same-PR refs only, with unique run IDs for pushes and dispatches. The 3 cancelled pushes and 1 cancelled dispatch cannot be explained by that PR rule. Z:49–57,272–274 disables fail-fast and sets 90-minute job and 60-minute RLS limits. Neither accounts for unassigned jobs.
* **Mac.** Y:53–78 cancels superseded PRs and coalesces pending main pushes while preserving a running main job. M `50550426776` and `49302137979` ended 21 and 24 s after newer same-branch PR triggers and `49107376236` ended 10 s after a newer push. Consistent with policy, without actor proof. Only the first has J data, showing a cancelled gate after 308 s queue and 192 s job execution.

### Failure evidence and fixes

M has 15 failures in 58 terminal runs (25.9%). L has 4 in 57 (7.0%), **all four** L runs with finished, assigned pairs. The only detailed CI logs are green. The local unit capture also ends with zero failures (U:42046–42047). The following J step durations include teardown and wrapper time. A failed step localizes the fault, while a failing test name requires separate evidence.

| Failed stage | Run IDs and failed step seconds from J | Diagnosis |
|---|---|---|
| Mac Worker, 8 of 14 exported Mac failures | `50448640217` 180, `50443697506` 181, `50443596501` 211, `50431457296` 229, `50429956778` 357, `50428972824` 268, `50426344999` 364, `49656261016` 330 | One file, `src/server/id-worker.integration.test.ts:86–109,221–287`. All reach the 180 s budget (`package.json:28`). **Two** have explicit timeout evidence below. Other six are timing suspects. Jobs consumed 13,595 s in total, of which 2120 s was Worker. |
| Mac RLS, 3 | `50548840628` 637, `49626254774` 1343, `49610139298` 1096 | First is consistent with a real stale source guard. Same branch `a81a54a0` failed before `76790120` passed, adding explicit VEN-01 normalization in `src/server/b026-vendor-estimates.integration.test.ts:223–230,312` (M `50553341997` commit message). Other two unknown. |
| Mac PR gate, 2 | `49457914719` 274, `49367618215` 237 | No substep output. Could be type, lint, rule or unit. |
| Mac proofs, 1 and missing J, 1 | `50525028685` 89, `49276117537` unavailable | Hold as unresolved. No inference from PR titles. |
| Linux shard 2 RLS | `50472274927` 3612, `50431457265` 1399 | First consistent with the 3600 s step cap. Second failed well before the cap. Sibling shard 1 passed both times. |
| Linux proof dispatch | `49497809020`, `49428166980` | Both jobs in each concluded failure without a terminal failed step. Last in-progress steps were RLS/RLS and PR gate/RLS respectively. Check Spot lifecycle and lost-runner evidence before attributing preemption. |

**Worker first.** M `50443697506`, `head_commit.message` lines 48–57 and 76–90 (also `git show -s --format=%B e68c27e9`) documents `50426344999` reaching verify after about 5.8 s, then timing out, and `50431457296` passing its body in 5.1 s before timing out in teardown. Already shipped in this tree are phase marks, bounded stop, asynchronous deletion and force exit. The change's own push still failed at 181 s. By contrast A:78329–78348 and B:78275–78294 show body done at 2.754/2.755 s and teardown stop resolved at 3.110/3.084 s. Neither green proves the stall fixed.

Keep the upload, authorization, persistence and teardown checks. Run on an isolated job with its own temp directory, disposable database and Worker lease (**CI-workflow change → exact-SHA GO**). Add a parent-process watchdog independent of the child's event loop, retain redacted phase, lag, disk pressure, child exit and cleanup diagnostics on failure, and fail on orphaned resources. Reproduce a blocked stop and late cleanup on a busy disposable runner before changing the harness. Do not extend timeouts or auto-retry failed assertions. Use a single diagnostic retry only for evidenced infrastructure loss, retain the original verdict. Track retries by head, attempt, phase and signature.

**Other timing cases.** M `50443596501` and `50448640217` commit messages describe a real org-local versus session-date fixture mismatch on UTC Linux. `src/server/b036-owner-liff.integration.test.ts:288–295` already takes the earlier date. Exercise both clocks across midnight and DST with fixed instants. This cannot be assigned to a specific failed L step from J. `src/server/b010-lock-order.integration.test.ts:96–130` uses a timed release and latency assertions, `b010-inversion.integration.test.ts:265–276,331–357` includes bounded waits. Observe the blocker and waiter with a separate connection, synchronize release using a barrier, use monotonic deadlines, and preserve real timeout, denial and upper-bound assertions on isolated PG. Slow passing files are not proven flakes. Require R1 repro, R2 citation for assertion changes and the repeat-error check in AGENTS.md:87–116.

## 3. What the database work actually costs

**289 tracked SQL files** at this ref by `git ls-files 'supabase/migrations/*.sql' | wc -l`, also 289 by filesystem glob. Endpoints are `supabase/migrations/20261018120000_schema.sql:1` and `20261231170100_privacy_f_validate.sql:1` in that directory. This counts files only. The architecture has three layers.

1. **Workflow setup.** Mac starts a disposable PG16 cluster and applies the stub, sorted SQL glob and seed once to the primary (Y:521–524,564–624, `scripts/db-reset.sh:2–14`). The separate function-privilege audit creates a scratch DB and replays under simulated hosted grants, including the special revoke (`scripts/check-function-privileges.sh:65–105,1827–1855`). Proofs can create their own disposable DBs (`scripts/red-on-base-db.sh:45`). Keep these independent.
2. **Shards.** Y:87,639–645 picks three. `scripts/ci-rls-shards.sh:68–91,94–144` stops the verified primary, makes two offline copies with clone-on-write or plain copy, restarts on separate loopback ports and verifies data directories. In Z, Linux independently starts PG17 and runs the full stub, migrations and seed **per matrix job**, only shard 1 runs privileges and proofs (Z:166–185,245–285). The unsharded command executes ordered batches successively (`package.json:19–24`, `scripts/run-test-lists.mjs:134–158`).
3. **Fixtures.** `src/server/test-database-clone.ts:5–46` already uses `CREATE DATABASE … TEMPLATE` on the designated disposable source, switches the process DB, restores it and drops only an owned clone. `b010-lock-order.integration.test.ts:17–40` does this per suite with reseeding. `statement-preview.integration.test.ts:21–70` mixes a clone with shared use. There is no universal per-test or per-file replay. The shared group includes direct access, reseeds, mixed fixtures and unknowns (`scripts/rls-shards.mjs:2–20,37–44`).

For a reproducible static census, flatten `node scripts/run-test-lists.mjs rls --list`, then search each path for `await\s+cloneTestDatabase\s*\(` and case-insensitive single-line `CREATE DATABASE` with/without `TEMPLATE`. **199** files call the helper directly (203 sites), **11** have inline template creation (e.g. `src/server/bank-matching.integration.test.ts:16–21`), **6** build blank historical fixtures, with `id-migration` overlapping the helper group. Counts are source hits, excluding indirect helper calls. The six are `utility-migration:31–43`, `id-migration:43,631–638,691–706`, `b002-historical-upgrade:34,51–53`, `b002-legacy-open-upgrade:24,41–43`, `id-purge-historical:21–28` and `notification-producer-upgrade:22–27` under `src/server/*.integration.test.ts`. They cost **31.25 s** combined file weight in appendix B including actual assertions. Preserve historical prefix, replay and upgrade semantics.

### Direct timing and remaining opportunity

Subtract the first log timestamp from the last tagged line for each step, dropping a leading BOM and truncating timestamps to microseconds. These spans can omit silent step overhead. Compare with J's whole-second step clocks in section 1.

| Stage | A seconds and lines | B seconds and lines |
|---|---:|---:|
| Start PG | 0.696 · 37795–37905 | 0.616 · 37791–37901 |
| Stub + all migrations + seed | 5.404 · 37906–43890 | 5.465 · 37902–43886 |
| Privilege replay | 1.507 · 43891–43990 | 1.516 · 43887–43986 |
| Cluster copies and restart | 1.157 · 44151–44181 | 1.194 · 44106–44136 |
| RLS execution including in-suite setup | **747.600 · 44182–77744** | **768.951 · 44137–77690** |

Provisioning excluding privilege verification totals **7.26/7.28 s** by sum, compared with over 12 minutes of RLS. Summed top-level TAP case durations were 1390.81/1402.18 worker-seconds versus 1559.69/1572.42 invocation-seconds (appendix B). The residual includes startup, hooks, DB lifecycle and IPC. Some fixtures also run inside cases. These logs cannot isolate clone latency or pure assertion time. Add monotonic create, migrate, seed/reset, clone, test and cleanup spans per invocation, with no connection material. Diagnostics confined to the unprotected `scripts/rls-shards.mjs` and fixture helpers are routine. Timing spans that touch protected `scripts/ci-rls-shards.sh` or other `scripts/ci-*` files are **CI-workflow changes → exact-SHA GO**.

* **Migrated template.** Incremental saving from adding the helper where already used is **zero**. A hypothetical fresh replay for every Mac shard costs an extra `(3−1) × 6 = 12` runner-seconds at G median versus about 1 s copying, roughly 11 s already avoided if serial. Across independent hosts a template cannot cross clusters. At L median apply of 19 s pooled over 7 green apply steps, eliminating duplicate setup at N=4/8 saves at most **57/133 aggregate seconds** before distribution and restore, near zero critical-path gain if parallel. Per extra eligible suite now doing a full replay the gain would be `replay + seed − clone − reset`. No such general replay population is established. Use one immutable, drained, same-major template per isolated cluster, clone before mutable suites and reset explicitly. Reject busy sources and never evict other sessions.
* **Squashed baseline.** Keep all migrations canonical. Build a CI-only logical snapshot from a trusted clean prefix, keyed by ordered filename and byte hashes, stub, deterministic seed, PG major, extensions, role defaults and locale. Restore into a fresh disposable cluster and apply the suffix. A 2 s restore including suffix (hypothesis) against 6/19 s G/L medians saves **4/17 s** per job before verification. A cache miss, download or verification can erase this. Defer until setup is material.
* **Equivalence proof.** Independently replay from zero and restore-plus-tail on the same major. Extend `scripts/pg17-synthetic-rehearsal.sh:327–347,454–472` and `scripts/pg17-restore-compare.sql:2–12,43–93,135–154,174–200`. Sort by stable schema-qualified identity, preserve exact definitions and compare SHA-256 of canonical rows and a readable object diff. Include ownership, role memberships, schema/table/column/function ACLs and defaults, RLS enable/force, policy roles, commands, USING/CHECK, definer/search path, triggers, sequences, constraints, extensions, indexes, views, comments and synthetic seed content. Normalize only nondeterministic IDs and approved volatile fixture fields. Missing classes, unexpected rows, empty fingerprints, key mismatch or failed positive/negative probes invalidate the cache and require full replay. Re-prove on prefix/tool changes and nightly. Keep clean migration, upgrade, grant and two-reference catalog-delta proofs independent of any snapshot.

## 4. Schedule by time and dependencies

**Historical distribution (baseline ref).** Use the two-trace weights in appendices A and B. `RLS_SHARDS=3 node scripts/rls-shards.mjs --list` reports count mode without `scripts/rls-durations.json`. A:44212,67870,51233 and B:44167,67816,51188 report the following in shard index order.

| Mac shard | Files | A/B elapsed s | A/B TAP invocation s | Constraint |
|---|---:|---:|---:|---|
| 0 | 123 | 385 / 379 | 379.94 / 374.56 | All shared-state files travel together |
| 1 | 107 | 747 / 769 | 742.22 / 763.41 | Large lock and repair integration cases |
| 2 | 107 | 442 / 438 | 437.54 / 434.46 | Private cases |

On the old two-shard Linux lane, `node scripts/ci-shard-rls.mjs --shard I/2 --weights 38,62 --list` for I = 1 and 2 yields 93/112 contiguous segments, 129/208 files, costing **406/1160 Mac-weighted seconds** and splitting the Mac shared group 73/50. That algorithm weights segment file counts (`scripts/ci-shard-rls.mjs:62–109`, Z:268–274). Shard 1 also carries the gate, build and Worker. Do not assume equal DB cost, shared-state equivalence or equal runner speeds.

**Packing algorithm.** Enumerate from the checked-out head, key by file plus command and batch. Take the two-trace arithmetic mean per file. Collapse dependencies, sort descending by summed seconds, assign to the lightest bin breaking ties by lowest index, then restore original order within each bin. For RLS preserve `dependencyKey`, every shared file, repetition, invocation boundary, prefix and b021-base expansion (`scripts/rls-shards.mjs:30–44,51–75,94–105,194–219,234–253`). The shared group alone weighs **377.25 s**. The code's extra tie-break by fewest units is fine. Keep unknown RLS in shared, use a median for unmeasured weights only, and never use timing data for membership. Periodically refresh reviewed weights from recent green same-platform runs. Keep telemetry out of shared manifests.

| N parallel jobs per suite | Unit, TAP-only s | Unit, process estimate s | RLS loads in s with current group | RLS max if every file independent |
|---|---:|---:|---|---:|
| 3 | 145.5 | 212.6 | 522.0, 522.0, 522.0 | 522.0 |
| 4 | 110.7 | **162.0** | **391.3, 391.6, 391.5, 391.5** | 391.6 |
| 8 | 78.5 | **93.6** | **377.2**, 170.0, 169.6, 169.7, 169.6, 169.7, 170.1, 170.0 | 195.8 |

* **Unit.** Partition within each of the five existing chunks, sum the slowest bin per chunk, allow one active test process per job for this calculation. TAP sums to 432.33 s. Process weights use each rounded `# test-file … seconds=` from A/B with zeros imputed at 0.25 s (midpoint of `[0, 0.5)`, 286/300 zero readings respectively), mean across logs, **633.25 s** total. Slowest bins by chunk at four are 96.125, 8.5, 0.5, 31.375, 25.5 s and at eight 48.125, 8.5, 0.25, 15.75, 21 s. Raw rounded zeros instead give 144.5/86 s. Preserve serial chunk semantics until cross-file independence is proved, particularly browser ports and temp paths. If the entire final chunk must stay serial use its measured 96 s instead of 25.5/21. Prefix validation, per-file process groups, timeouts, exit and TAP checks stay (`scripts/test-chunks.mjs:200–239,312–357,472–509`). Existing per-host pools already overlap work. A four-way split saves little over the observed 180 s mean and can lose after setup.
* **RLS.** Sum of file means **1566.06 s**. The last column is sensitivity only. Moving from four to eight while preserving dependencies saves **14.4 s**, versus about 196 s of potential eight-way wall after fixture isolation. Prove isolation first with immutable seeds, private clones, independent and reordered runs, then compare fingerprints and case results with the original chain. Avoid packing by a regex alone when a suite calls shared helpers. Keep mixed sources shared until audited.
* **Execution.** Each parallel job gets an independent ephemeral PG on loopback with its own datadir, ports, socket, seed, temp area, synthetic identities, pinned tools and cleanup. No shared writable template or cross-job state. Guard destructive paths, database identity and libpq overrides (`scripts/rls-shards.mjs:108–130`, `scripts/ci-rls-shards.sh:20–39,68–91`). Unit jobs should not receive DB access unless needed. Keep them isolated even if identical images include PG. N unit and N DB jobs concurrently need 2N slots before other work. For an actual matrix require a trusted exact-set fan-in of all file IDs and counts, missing or duplicate cases fail, and preserve the unsplit `gate:pr` until an equivalent gate is approved. A partial unit run cannot certify R3.

For equal-speed independent jobs the four/eight-way **suite walls including startup** are 220.8/152.4 s for unit and 460.4/446.0 s for RLS using the bootstrap budget below, before queue and reporting. These unit figures assume independently safe chunk placement with one process per job and no inter-job synchronization cost. Maintain within-job order. If a chunk depends on all jobs completing a previous chunk, budget explicit barriers or keep it intact.

### Proposed follow-up matrix and end-to-end budget

Candidate follow-up to item 0 (**CI-workflow GO**): keep the **complete PR gate** in one job with copy, disposable PG, privilege audit and proofs. Schedule the separately required function-redefinition guard on the least-loaded DB job as above, before its RLS execution, with one guard receipt required by the fan-in. Run a separate build → Worker job against its own seeded PG. Start four DB jobs in parallel (six slots), or two DB jobs for the minimum safe PR set (four slots). Only duplicate bootstrap, never share the Worker build across untrusted heads. Defer splitting unit. Maintain required Mac checks during shadowing. The reconstructed timing budget below uses the historical measured stages and excludes the proposed guard's additional time. Measure its effect on the slowest job before claiming the target.

Compute per G job `front = job start → PR gate start`, `tail = Worker end → job end`, `boot = front + start PG + apply + tail`. Recompose the following by job, then take quantiles (J, G, section 1). This conservatively includes PR context even on shards.

| Reconstructed work | p50 / p90 seconds on G timings | Scheduling use |
|---|---:|---|
| boot | 35 / 58.8 | Paid once per isolated job |
| boot + PR gate + copy + privilege + proofs | 310 / 413.4 | Intact guard job |
| boot + CF build + Worker | 141 / 286.8 | Independent build job |
| Full DB at four | 58.8 + 391.64 + 10 = **460.44** | Slowest bin plus bootstrap and assumed overhead |
| Full DB at eight or minimum safe selection | 58.8 + 377.25 + 10 = **446.05** | Shared group dominates |

The extra 10 s is a planning reserve for process overhead and additional invocations. A/B observed gaps between shard elapsed and summed TAP are 3.54–5.59 s (section 3 and appendix B). Assume another 25 s per wave for dispatch, aggregation and status. Then `max(413.4,286.8,460.44) + 25 = 485.44`, round up to **490 s = 8.17 min**. The selected path budgets about **471 s = 7.85 min** before backlog. These are design budgets using observed inputs. The new p90 is unmeasured. With full DB, assigned runner throughput must keep the 391.64 s component below `600 − 25 − 58.8 − 10 = 506.2` s (about 1.29× the Mac trace) if the other terms hold. The historical Spot Linux PR gate alone exceeded the target (section 1). The hosted six-way lane's observed 19.2 min whole run (item 0) is the new comparison point. Re-benchmark the gate and runner setup before expecting the projected 8.2 min. At one Mac job and unchanged sequencing, reweighting alone suggests `1202 − 758 + 522 ≈ 966` s, or **16.1 min** before queue.

**Burst test.** Sort all 60 M `created_at` arrivals, including pushes, give every trigger a fixed 490 s service time, no supersession or retries. For each, reserve the earliest free whole matrix, `start = max(arrival, free)`, update `free = start + 490`. Score the 40 PRs. One matrix gives 0/281 s p50/p90 queue, 12.85 min p90 latency and 34/40 under target. Two give 0/0 s queue at those percentiles and **39/40** under target, with a worst wait of 467 s. Three admit all immediately. Therefore reserve up to **12 equivalent slots** for two full waves, or 8 for two selected ones, with a burst option and a separate train reservation. Cold starts, omitted reruns and slower machines can worsen this result. Validate real queue tails before making a service commitment.

## 5. Runner capacity

**Historical runner inventory.** One Mac runner ID across assigned jobs in J, no overlapping assigned completed Mac intervals. Y:53–78 uses a single self-hosted macOS runner. Check for a running CI job before heavy local proofs, defer them and record overlap. Use a common scheduler or resource lock to avoid concurrent jobs contending for the same machine.

Z:29–57,85–111,185–186 requests two self-hosted Linux jobs with PG17 at the historical baseline. J shows **8 distinct completed assignments**, two per run, peak **2** simultaneous by a sweep of start/end intervals, plus an unfinished assignment in `50553686177`. Item 0 supersedes this ordinary two-job lane with hosted Linux and six RLS shards.

**Compare identical heads before changing capacity.** Match J by M/L head SHA and event and take completed step seconds from Mac and historical Linux shard 1 respectively. Both Linux pairs failed on shard 2, so these are comparable stage samples only.

| Head | M / L job export IDs | npm ci, Mac / Linux | PR gate, Mac / Linux | CF build, Mac / Linux |
|---|---|---|---|---|
| `1120aefc` | `50472274776` / `50472274927` | 7 / 84 | 202 / 965 | 60 / 334 |
| `24a7b2ec` | `50431457296` / `50431457265` | 16 / 90 | 245 / 966 | 87 / 357 |

The historical Linux gate took **3.94–4.78×** as long by division. OS, cache, toolchain, resource pressure and VM differ. Avoid extrapolating this ratio to other jobs or to the new hosted lane.

### Workload and runner-minute worksheet

M/L count 60 runs each over 6.504/6.460 days (last minus first creation UTC / 86400). At 30 days this is **277 M** (40 PR, 20 push → approximately 185 PR, 92 push), **332 M attempts** using 72 observed attempts, and **279 L** triggers. There are 57 common (SHA,event) keys. Use M alone to size one replacement lane. Latest 24 h ending Dec 20 00:07:32 UTC has **24 M triggers**, 18 PR and 6 push → **720/month** at sustained burst volume. Dec 19 PT itself is incomplete with 13 M triggers since 08:00 UTC. No volume is extrapolated from the requested train size.

Use `Σ ceil(job seconds / 60)` for a conservative whole-minute worksheet, excluding queue. G median at 1202 s gives **21 min × 277 = 5817 min/month** for a single job of equal speed. The section 4 matrix budgets **7 + 5 + 4 × 8 = 44** runner minutes full. Minimum safe selection is **7 + 5 + 8 + 2 = 22** (private smoke 28.17 s + 58.8 + 10, section 6). At B additional integration waves per month, F fraction of PRs requiring full matrices and a nightly full run, use

`minutes = 185 × (22 + 22F) + 92 × 44 + (30 + B) × 44 + retry minutes`.

Count each distinct push, integration and nightly wave. For planning **B = 30** (one extra batch daily), F = 0 and no retries gives **10,758 min/month**. All PRs full gives **14,828**. The 24 h pace at F = 0 gives **22,440**. With no extra waves, 277 full matrices use 12,188 min, or 14,608 at 332 attempts. One further full rerun uses 44 min. These are estimates for the proposed matrix, independent of the six-shard hosted observation.

For the historical Linux lane, sum the 8 J assigned completed durations = 16,264 s. At the L span this projects **20.98 job-hours/month** (`16264 / 3600 × 30 / 6.460`). This small, failure-heavy sample includes proof dispatches, excluding provisioning and lost VMs.

### Platform comparison and recommendation

| Option | Technical trade-off |
|---|---|
| Separate self-hosted Macs | macOS parity, separate machines required for isolation. |
| Self-hosted Linux, warm or elastic | Cold boot, interruptions and slower gate observed in the Spot-era sample. |
| GitHub-hosted standard Linux matrix | Clean isolated images. Now measured on six shards (item 0). Benchmark full gate, PG and browser setup. |
| GitHub-hosted larger Linux matrix | Compare throughput and launch delay on identical pinned heads. |
| AWS CodeBuild Linux | Separate trust, checkout and status integration would require review. |

Prioritize measured rebalancing on the hosted lane and PG17 integration rehearsals. Compare alternative capacities only when the standard hosted matrix's measured bottleneck warrants it. Check concurrency limits, trusted image, runner isolation and toolchain parity on identical pinned heads. Record peak slot usage, runner minutes per green head and p90 during concurrent traffic, including retries, E2E and supporting workflows. **CI-workflow GO** applies to runner, job topology or status wiring changes. Offline benchmarks and planner experiments are routine.

## 6. PR impact selection without a coverage escape

**Run selected work as early feedback first.** Current R3 requires full RLS for SQL, schema and policy changes (AGENTS.md:97–100). Keep that gate on affected PRs and all existing merge requirements until a separately approved migration of checks. Full suite always runs on the integration head, every distinct merge candidate and nightly on main. One PG17 run per identical batch candidate can serve both integration and queue only if the tested commit and required evidence are identical. A selected run must never emit the status of a full run.

### Trusted selector

1. From the trusted base, enumerate the complete unit, Worker and RLS inventories for base and proposed tree using the same validated rules. Compare a NUL-delimited merge-base diff, including both ends of renames, deletes, content and mode changes, to the candidate. Treat paths/manifests as data. No head code runs in the status writer. Key results by base, head, prospective tree, test inventory, selector version and platform.
2. Build reversible edges from TS/TSX imports, re-exports and dynamic routes through handlers, repositories and RPCs to typed SQL references. Parse migrations for reads/writes, policies, grants, views, triggers, function calls, foreign keys, implicit writes and role inheritance. Union old and new edges with catalog dependencies and observed suite-to-object access from full disposable runs. Include callers of changed functions and downstream readers of writes. Keep transitive closure, with reviewed explicit edges for dynamic SQL. A cold or stale graph, unresolved dependency, missing diff, parse failure or unknown path forces full execution.
3. Select all modified tests and their dependency groups, all suites reaching an affected node, adjacent invariants, the smoke set and full unit. Close over fixture ordering and bootstrap dependencies. A removed or excluded test requires explicit review. Emit a sorted receipt with reason per suite and omitted group, coverage hash and missing edges. Compare receipts to full runs on the **same** candidate. Any missed failure suspends selection and adds a regression edge before re-entry.

| Change | Required routing examples |
|---|---|
| Presentation-only vendor case | Follow `src/app/v/[token]/page.tsx` and vendor component through the vendor reader. Include B026 byte and account guards, B025 document, B065, B095, B101 and B104 families where connected. Full unit includes vendor token/brand and B017. See `src/server/b026-vendor-estimates.integration.test.ts:223–230,312`. |
| `property_owners` or ownership clock | Include B036 positive and denial controls, statement readers, repair owner defaults/overrides, B092 and all affected lease and invoice joins. `src/server/b036-owner-liff.integration.test.ts:288–295` and `repair-owner-default.integration.test.ts:129–131`. A migration also forces full RLS. |
| Payment locks, organization flags, payment-related functions | Expand to B010 lock-order, inversion, recipient/payer, S3 bounds, billing, deposits and statements. See `supabase/migrations/20261223090000_b010_f1_panel.sql:9–15` and `src/server/b010-inversion.integration.test.ts:42–46,212`. Shared flags or money semantics force full. |
| Auth, roles, tenant isolation, outbound, secrets, SQL or shared infrastructure | Full RLS including historical upgrades, grants and denials. Same for seeds, harness, CI, toolchain, lockfile, test inventory rules and unknown fan-out. Queue high-risk items with the relevant owner approvals. |
| Verified docs-only diff with no guard inputs | Full unit and mandatory controls plus minimum safe smoke group. Exclude from this shortcut all rule tables, proof inputs, inventories and workflow-related docs. |

**Smoke sizing.** In `tests/lists/rls/`, `before-base/001-legacy.txt:21`, `b021-base/001-legacy.txt:2` and `after-base/{007,031,033}-legacy.txt:3,2,2` resolve to phase0-rls-default, rls.test, B027 denial, B015 OFF matrix and B017 governance. Appendix B weights are 0.42, 1.49, 2.27, 17.89 and 8.01 s, about **30.08 s** raw. Keep the **entire 123-file shared group** containing the first two until independence is proven. This makes the minimum **126 files**, 377.25 s shared plus 28.17 s private = **405.41 s** before rounding. As a sizing example only, union this set with all RLS paths matching `b026-vendor|b025-|b065-|b095-|b104-|b101-`. The result is 137 files and 483.52 worker-seconds, two dependency-safe bins of 377.25 and 106.28. Actual closure can expand this to the full suite. Add bins if necessary, never truncate selection to a time quota.

### Always-on controls

* Run `npm run gate:pr` with the exact base, title and body. Typecheck, lint, R2 assertion protection and R4 Verification run with complete unit supplying R3 alongside typecheck. R1 requires an edge-case spec and a failing repro before a bug fix. Rerun RT proofs and pasted red-on-base commands, including process cleanup. No skip switch (`scripts/gate-pr.sh:2–16,43–57`, `scripts/check-pr-rules.mjs:315–364,599–666`, `scripts/gate-proofs.mjs:170–215,231–294`, AGENTS.md:87–116). Revalidate PR metadata on edit, including after integration is built. Retain copy, dependency/license checks, flag expiry, CF build and Worker, and existing E2E triggers (`package.json:7,19–35`, Y:517–522,647–687, `scripts/gate.sh:135–170,210–219`).
* Retain secret scanning on diffs, generated files and sanitized evidence, deny secrets in process arguments and logs, and preserve repo/fork checks, read-only test jobs and synthetic-only material. `scripts/db-migrate-argv.test.mjs:54–55,93–102` and `scripts/secrets-run-prod.test.mjs:186–191,249–262` cover particular leak classes. Y/Z do not establish a general secret scanner. Verify existing external enforcement. Adding a required scan is a **CI-workflow change → exact-SHA GO**. Preserve existing restrictions on privileges, credentials and real sends (AGENTS.md:78–85, Y:13–17,44–47,73–78, Z:18–20,29–48).
* Preserve B017 entrypoint scanning, first-DB-call permission boundaries, reviewed classifications and stale-hash failure (`src/server/b017-entrypoints.test.ts:25–30,196–229,245–285`). Always run flag-OFF and failed-lookup registry, consent, source and outbound boundaries, B027 inventory and executable negatives (AGENTS.md:66–73, `src/server/b073-flag-off-endpoints.test.tsx:3141–3156,3253`, `b027-denial-inventory.integration.test.ts:77–84,457`).
* Check migration order, immutable history, byte pins, restricted classifications, fresh replay, the proposed function-redefinition guard, RLS enablement, policy/ACL/default grants, denied anon and cross-org requests, SECURITY DEFINER path/revokes and function privileges. See `scripts/merge-check.mjs:182–212,260–303`, `src/server/phase0-rls-default.integration.test.ts:9–16,125–173`, `rls.test.ts:19–54,493–563,761–781` and `b017-custom-role-governance.integration.test.ts:110–176`. Keep synthetic data, clean teardown, negative controls, expected skip inventory and complete TAP counts. A newly skipped test or missing shard blocks promotion.

## 7. One integration result and the merge train

### The clocks and the limit of the planning model

Measure from the time a batch is ready (review, individual evidence, approvals and dependency order complete) to verified landing. Target **under 120 min**. Exclude approval waiting time from this compute model and publish it separately with human review and acceptance latency. The 33 PRs are a planning batch from the brief.

| Scenario | Formula | Wall time and savings |
|---|---|---|
| Re-CI once per updated main on a single runner | 33 × P median 1225.5 s (20.43 min) | **11.23 h**, or **17.42 h** using 1900.1 s per PR as stress. No external queue or failures included. |
| Same serial process after reaching 490 s per PR | 33 × 490 s | **4.49 h**, still misses. |
| One full PG17 wave using the only Mac PG17-labelled success as a proxy | J `50467274688` 1122 s + 33 × 30 s | **0.59 h**, saves **10.65 h**. Only one observation. |
| One hosted PG17 wave using item 0 as a proxy | 19.2 min + 33 × 30 s | **35.7 min = 0.60 h**, conditional on comparable batch workload, no additional guard overhead included. |
| Planning case for one full wave | Round G p90 1744.8 up to 1745 s + 33 × 30 s | **45.58 min = 0.76 h**, saves **10.47 h**, **14.8×**. G mostly ran PG16. |
| One wave at proposed matrix speed | 490 s + 33 × 30 s | **24.67 min = 0.41 h**, saves **10.82 h**, conditional on platform parity. |

The 30 s per member is an explicit budget for revalidation, ordered bookkeeping and landing, **unmeasured**. Compute savings from unrounded seconds. One wave has `7200 − 990 = 6210` s for queue plus validation, and exact 10× requires that portion to stay below `33 × 1225.5 / 10 − 990 ≈ 3054` s. Three planning waves plus one set of landing checks take **103.75 min**, four **132.83 min**. Split blocked or independently gated items out early. Extra PR updates, serial main CI competing for slots, review delays and failures can break the target. Running one such batch per day would save the stated hours *on that day*. The exports do not demonstrate that frequency.

**Gate constraints.** Retain strict base freshness, exact-head CI, non-author review, Verification, required migration sequencing and approvals. See hub `00-ops/RULES.md` and AGENTS.md. One full PG17 integration run is the compute model. A merge still requires evidence for each distinct commit or an approved protected batch protocol. The planning waves use historical timing without the new schema guard. Allow up to another two minutes per validating wave if the guard falls entirely on its critical path.

At the baseline ref, `scripts/merge-gate.mjs:6–23,25–65,104–106` rejects CI changes for GO review, selects the latest result per job on one head, and accepts Mac green or both Linux successes from the same run ID, subject to an explicit failure veto. Cancellation alone cannot supply green. Item 0 keeps this contract with the two compatibility jobs for the six hosted shards. `.github/workflows/merge-gate.yml:3–34,38–62` reads trusted main and `merge-check.yml:23–36,76–87` reports information. Verify branch rules, triggers, lane activation and required status names before a further cutover. Keep existing required checks until any proposed replacement receives exact-SHA CI-workflow GO. New matrix wiring must preserve trusted job inventory and the writer's contract atomically.

### Preferred path under current constraints

1. **Plan a deterministic stack.** A read-only planner pins main, ordered PR IDs, base/head SHAs, tree hashes after each merge, approvals, PR body evidence, migration filenames/digests, toolchain and inventory. Exclude unresolved conflicts, pending GO, drafts and unsafe prefixes. Each prefix must be independently releasable or land only as part of an approved atomic unit. No intermediate main may rely on a fix from a later PR.
2. **Test one immutable candidate.** Construct ordered merge commits on the integration branch, with source ancestry intact. Use one protected integration PR for eligible work and only one full PG17 run on that exact candidate. Run all required checks, unit, complete DB inventory, clean migrations, the function-redefinition guard, privileges, proofs, build and Worker. Y:521–551 at the baseline ref uses PG16. Keep compatibility evidence required by the current checks. With parallel runners use the slower wave for wall time and count both for runner utilization. If serialized, two 1745 s waves plus 990 s of landing take 74.67 min, about 9.0×. Keep each member's individual review, Verification and required head checks, and review the combination. Do not reuse PR-body proof from an unrelated head.
3. **Land exactly what passed.** Re-read main, heads, approvals, current PR body digests, candidate SHA and predicted merge tree immediately before a protected merge. Use an exclusive train coordinator and require expected-head matching, strict base freshness and normal server-side protections. Prefer one protected landing of the already ordered stack, then verify tree, ancestry and per-PR closure. Never fold independently gated migrations into a single landing to evade order.
4. **If separate ordered merges are required**, one final green does **not** prove earlier prefix SHAs. No additional validation is appropriate only under an explicitly approved server-enforced batch protocol recognizing the frozen sequence and prevalidated prefixes. Verify the expected prior main and resulting tree after each step. With strict individual checks still required, use normal per-prefix CI or a supported queue and report the extra waves. Keep ordinary main-push observability and release evidence. Do not forge statuses, turn off strictness, admin-merge or force-push.
5. **Invalidate safely.** Any changed base outside the planned sequence, changed head/order, conflict resolution, missing member, changed required evidence, failed check or mismatch stops the train. Rebuild from actual main, isolate the failing dependency or bisect, and run full CI on each new candidate. Preserve receipts for identical unchanged evidence only. A partial landing leaves a verified prefix. Revert through a normal reviewed PR where appropriate and fix DB changes forward. No deploy, flag activation or release acceptance follows from a merge.

**Native queue versus script.** If native merge queue is eligible, evaluate GitHub's server-managed candidates, invalidation and batching. Wire required checks to `merge_group` (absent in Y:21–31, Z:6–16 and `ci.yml:3–13`), validate synthetic head, member list and PR context, and test actual group sizes and failure isolation. Expect CI per distinct group, without assuming a 33-member group. Queue and workflow wiring require CI-workflow GO. A local planner plus protected integration PR is feasible to rehearse now. It needs auditable queue state, a single writer, race checks, restart safety and explicit authorization for writes. A script alone cannot confer server-side merge guarantees.

## 8. Stop generating avoidable conflicts

| Shared file and safety property | Derivation and proof to retain |
|---|---|
| `package.json:19–24,28,39–49` — every eligible test reaches its intended command | **Already auto-collected.** Preserve `scripts/run-test-lists.mjs:9–33,37–53,61–82,86–150`. Scan src/scripts deterministically, validate routing, exclusions, duplicate and symlink rejection, dedicated Worker and ordered overrides. Add only uniquely named exception manifests. Avoid new shared aliases for normal tests. Compare old and new ordered command/file multisets, nested b021-base, intentional exclusions and shard union. Prove missing/duplicate paths fail. No new credit for a change already landed. |
| `scripts/write-pr-migrations.mjs:11–21,1118–1182` — byte-identical ordered staging bundle and explicit add-only reason | Preserve the pinned historical bundle base separately from current PR merge-base. Freeze historical classifications. For new migrations derive a sorted diff, statement inventory and digest from committed blobs, with a unique per-migration reviewed sidecar for classification, reason, spec and hash. Reject unknown, stale, missing, extra or malformed declarations, altered history, deletion, timestamp collision and unavailable base. Local untracked previews cannot certify an artifact. Keep `scripts/migration-classification.mjs:1–21` historical review protection and require exact comment-only proof for any allowed exception. Derive risk independently with `scripts/merge-check.mjs:182–212,276–303` and actual catalog delta. A bundle's add-only label cannot grant the narrower merge tier. Diff old/new manifests, copied bytes and permission reports. |
| `src/server/lease-rules.test.ts:140–152,404–423` — lease idempotency migration stays unique, additive and in order | Preserve target `20261027130000`, predecessor `20261027120000`, earlier cutoffs and exact SQL constraints. Freeze a reviewed prefix including the known historical suffix. Replace the ever-growing later-array edit with a protected base tree plus independently approved per-migration additions. Require unchanged bytes/names for existing rows, canonical unique timestamps above the base maximum and exact union with approved new rows. Verify the target's single position and every later file against that independent set. Negative fixtures for removal, replacement, unreviewed addition, rename, backdating and duplicate timestamp. Comparing discovery with itself loses the guard. |
| `src/server/b017-non-feature-boundaries.json:1–10` — explicit security exceptions are reviewed | Keep `src/server/b017-entrypoints.test.ts:25–30,196–229,245–285,291–308` AST scanning and exact hash input. Store one reviewed exception per stable file/export key with reason, classification, permission key and pinned SHA-256. Deterministically assemble in memory and reject missing, duplicate, orphaned or changed entries. A generator may show a proposed diff but must never bless a changed implementation by recomputing both sides. Independent review and owner approval where required bind changed hashes. Prove equivalence against the frozen JSON and mutate a route, a guard order and a stale key to prove rejection. |

Keep R2 `Spec-Change:` and independent review for assertion changes even in a tooling refactor. Preserve historical receipts and rollback to the previous reader on parity failure.

## 9. Verification and rollback before promotion

Start with read-only timing receipts and compare predicted versus actual shard walls. Run the shadow comparison on identical commit SHAs and pinned integration trees with normal CI still authoritative. Adding or changing a shadow workflow for these runs is a **CI-workflow change → exact-SHA GO**. Include broad SQL, auth, UI, Worker, docs, conflicting stacks, missing shards, stale cache, rerun attempts and cancelled jobs. Prove old/new inventory and executable-case parity, zero unexpected skips, zero missed failing suites, isolation and reproducible cleanup. A lost shard, incomplete diff, untrusted status source or fingerprint mismatch requires full independent verification.

For a proposed pilot, collect at least **30 consecutive PRs and 3 ready batches** (design thresholds), include peak traffic and report cold/warm and platform samples separately. Record created-to-first-actionable feedback, actual merge readiness, queue, attempts, runner minutes per green, failure reason and freeze-to-verified-main wall. Publish cancelled/unfinished counts alongside p50/p90. Require p90 feedback **<10 min**, each pilot train **<2 h**, and compare serial hours saved on like-for-like ready work. Track first-open-to-merge separately to test the broader delivery claim. On a missed defect, unsafe prefix or conflicting evidence, stop the pilot, restore the original full checks and serial protected process and preserve diagnostics.

## 10. Open follow-ups

- **Batch-internal resurrection (MED, function-redefinition guard).** The removal record is built only from current main's history. In an integration batch, member A's migration can remove an item with a valid `Redefines:` declaration, and a later sibling migration with a stale body can restore it; that reads as a plain addition and passes. Fix: append each newly applied migration's removals to the record during the candidate replay, and add an acceptance row where one batch member removes a branch and a later member restores it (must fail on Mac, Linux and the integration branch).
- **Common-unit false positives (LOW).** Very common units such as `RETURN NULL;` can trip resurrection detection; the escape is a precise `Redefines:` line. Revisit after the first month of runs.

## Appendix A. Slowest 30 unit files

Sort by the unrounded two-log mean TAP seconds, descending. Extract each file between the exact `# test-file <path>` header and its matching exit footer under PR gate. Take the final `# duration_ms` divided by 1000, never nested sums. The rounded process seconds also include loading and exit. U is context only. Files without a repo directory prefix are under `src/server/`, including its subdirectories. References are A / B / U raw lines as defined in section 1. Process timing and buffering are in `scripts/test-chunks.mjs:312–357,475–509`.

| Rank | Unit path | Mean TAP s | TAP A / B | Process A / B | U TAP | A / B / U lines |
|---:|---|---:|---:|---:|---:|---|
| 1 | `vendor-receipt-pdf.test.ts` | 37.50 | 39.29 / 35.70 | 40 / 36 | 32.63 | 26703–26754 / 26699–26750 / 29477–29536 |
| 2 | `vendor-token-brand.test.tsx` | 27.88 | 30.09 / 25.67 | 31 / 26 | 23.10 | 24995–25066 / 25198–25264 / 25354–25431 |
| 3 | `scripts/ci-mac-runner-disk.test.mjs` | 22.86 | 27.01 / 18.70 | 27 / 19 | 16.18 | 22560–22941 / 21433–21814 / 19363–19818 |
| 4 | `brand-v3-kit.test.tsx` | 20.39 | 20.39 / 20.38 | 21 / 21 | 20.42 | 36839–36920 / 36835–36916 / 41177–41272 |
| 5 | `owner-shell-v3.test.tsx` | 15.53 | 16.39 / 14.68 | 17 / 15 | 12.98 | 26388–26464 / 26384–26460 / 29111–29200 |
| 6 | `scripts/red-on-base.test.mjs` | 14.69 | 14.88 / 14.50 | 16 / 15 | 16.95 | 35024–35095 / 35020–35091 / 39054–39137 |
| 7 | `shell-v3.test.tsx` | 11.37 | 12.06 / 10.69 | 13 / 11 | 8.90 | 25530–25656 / 26012–26138 / 27957–28106 |
| 8 | `b073-flag-off-endpoints.test.tsx` | 11.19 | 12.40 / 9.97 | 14 / 11 | 13.36 | 13539–13979 / 12985–13425 / 13280–13803 |
| 9 | `b011-r3mo-ui.test.tsx` | 10.61 | 10.45 / 10.76 | 11 / 11 | 12.36 | 35250–35566 / 35246–35562 / 39317–39694 |
| 10 | `scripts/merge-check.test.mjs` | 10.38 | 10.33 / 10.43 | 11 / 11 | 12.71 | 26520–26701 / 26516–26697 / 29260–29475 |
| 11 | `scripts/gate-proofs.test.mjs` | 10.04 | 10.95 / 9.13 | 11 / 9 | 11.51 | 34951–35022 / 34947–35018 / 38812–38895 |
| 12 | `consent-entrypoints.test.ts` | 9.34 | 10.32 / 8.35 | 19 / 16 | 6.72 | 24208–24299 / 24375–24466 / 25245–25352 |
| 13 | `scripts/test-chunks.test.mjs` | 8.83 | 8.82 / 8.83 | 9 / 9 | 11.19 | 14792–15029 / 16567–16804 / 17215–17497 |
| 14 | `b025-document-protocol.test.ts` | 7.64 | 7.51 / 7.78 | 8 / 8 | 7.20 | 26466–26518 / 26462–26514 / 29202–29258 |
| 15 | `b090-flag-off-sql-parity.test.ts` | 7.53 | 8.26 / 6.79 | 9 / 7 | 6.58 | 33756–33812 / 33668–33724 / 37272–37349 |
| 16 | `third-party-licenses.test.ts` | 6.20 | 6.79 / 5.60 | 7 / 6 | 5.52 | 19073–19189 / 18993–19109 / 21236–21373 |
| 17 | `line/login-token-es256.test.ts` | 6.12 | 6.13 / 6.10 | 6 / 6 | 6.13 | 22203–22316 / 23202–23315 / 25822–25952 |
| 18 | `consent-view-guard.test.ts` | 5.89 | 6.33 / 5.44 | 9 / 8 | 4.97 | 27765–28076 / 27761–28072 / 30725–31096 |
| 19 | `esign/line-source-guard.test.ts` | 5.79 | 6.27 / 5.31 | 6 / 5 | 5.08 | 34918–34949 / 34914–34945 / 38307–38342 |
| 20 | `r34-handover-ui.test.tsx` | 5.76 | 5.71 / 5.80 | 6 / 6 | 6.20 | 36022–36183 / 36018–36179 / 40222–40413 |
| 21 | `scripts/gate-pr.test.ts` | 5.69 | 6.02 / 5.36 | 6 / 6 | 4.29 | 33091–33132 / 33273–33314 / 36218–36265 |
| 22 | `b017-entrypoints.test.ts` | 5.58 | 5.98 / 5.19 | 9 / 8 | 4.65 | 27661–27763 / 27657–27759 / 30603–30723 |
| 23 | `src/i18n/copy-guard.test.ts` | 5.09 | 5.71 / 4.46 | 6 / 5 | 3.96 | 17738–17904 / 17693–17859 / 18956–19153 |
| 24 | `src/lib/pdf-render.test.ts` | 4.69 | 4.94 / 4.44 | 5 / 5 | 3.81 | 17681–17718 / 17654–17691 / 19155–19196 |
| 25 | `b071-renewal-mounted.test.tsx` | 4.66 | 4.66 / 4.66 | 5 / 5 | 5.17 | 35685–35781 / 35681–35777 / 39829–39942 |
| 26 | `b131-round2.test.tsx` | 4.53 | 4.56 / 4.50 | 5 / 5 | 4.85 | 36602–36708 / 36598–36704 / 40903–41028 |
| 27 | `b114-tenant-handover.test.tsx` | 4.22 | 4.24 / 4.20 | 5 / 5 | 4.62 | 36333–36434 / 36329–36430 / 40589–40708 |
| 28 | `b089-tenant-ui.test.tsx` | 4.01 | 4.11 / 3.91 | 5 / 4 | 4.29 | 35909–36020 / 35905–36016 / 40089–40220 |
| 29 | `mgt169-reject-mounted.test.tsx` | 3.98 | 3.71 / 4.25 | 4 / 4 | 3.71 | 36922–36964 / 36918–36960 / 41274–41322 |
| 30 | `b074-global-search-mounted.test.tsx` | 3.66 | 3.66 / 3.65 | 4 / 4 | 3.68 | 37483–37504 / 37479–37500 / 41913–41936 |

**Sensitivity to the clock.** Sorting instead by mean rounded process seconds, ties by path, gives the following ranks. Numbers refer to the table above. Additional paths carry their own exit-line references. This shows the cost of process startup and shutdown in the scheduling metric.

* 1–10 · 1, 2, 3, 4, 12, 5, 6, 8, 7, 10.
* 11–20 · 9, 11, 13, 22, 18, 14, 15, 16, 21, 17.
* 21–30 · 20, 23, 19, 24, 25, 27, 26, 28, `owner-report-v3.test.tsx` (A:22168, B:22749), `b071-renewal-ui.test.tsx` (A:3702, B:3761).

## Appendix B. Slowest 30 RLS files

These are **measured invocation times or estimated shares**, sorted by unrounded arithmetic mean, descending. The Mac runner buffers each shard before printing (`scripts/rls-shards.mjs:166–178,194–219`). Differences between adjacent output timestamps inside a shard would be misleading.

* Match the ordered inventory from `node scripts/run-test-lists.mjs rls --list` and the three-way planner in section 4. Group by original batch inside each shard. In shard order 0, 1, 2 the counts are 77, 76, 60 TAP streams in **each** log. A:44213–51231,67871–77742,51234–67868 and B:44168–51186,67817–77688,51189–67814. Each stream runs from `TAP version` to final `# duration_ms`. The two heads have the same list and runner files as this checkout (diff `scripts/` and `tests/` against the refs in section 1). Confirm names against the actual TAP order.
* **191** single-file invocations use that final duration directly. **22** multi-file invocations contain **146** files. Sort full paths within each, align top-level test names to the source and parameterized loops, including imported registrations (e.g. `src/server/j32-full-bill-a1.integration.test.ts:5`, `src/server/esign/line-source-guard.test.ts:18–73`). Sum only lines matching `^  duration_ms: ` per file. Allocate the remaining batch duration equally among its files. This is an estimate of hooks and launch overhead, with possible rank changes near ties. The method conserves each batch total. For exact future attribution record process start/stop and path directly.
* “Files” is the invocation size. For singletons the citation points to total duration. For shared invocations it gives first–last case duration lines → batch total line in each log. Paths use the same convention as appendix A.

| Rank | RLS path | Mean s | A / B s | Files | A / B lines |
|---:|---|---:|---:|---:|---|
| 1 | `b010-inversion.integration.test.ts` | 93.89 | 93.81 / 93.97 | 1 | 71830 / 71776 |
| 2 | `b010-lock-order.integration.test.ts` | 69.09 | 69.07 / 69.10 | 1 | 71705 / 71651 |
| 3 | `repair-owner-override.integration.test.ts` | 50.56 | 50.81 / 50.30 | 1 | 71020 / 70966 |
| 4 | `repair-owner-default.integration.test.ts` | 50.16 | 50.27 / 50.04 | 1 | 70915 / 70861 |
| 5 | `b056-pause.integration.test.ts` | 38.56 | 38.51 / 38.61 | 5 | 48448–48537 → 48667 / 48403–48492 → 48622 |
| 6 | `j32-c-deposit.integration.test.ts` | 36.14 | 36.59 / 35.69 | 17 | 45334–45713 → 46025 / 45289–45668 → 45980 |
| 7 | `s3-lock-bounds.integration.test.ts` | 30.10 | 30.10 / 30.10 | 1 | 72351 / 72297 |
| 8 | `mgt170-postlease-electricity.integration.test.ts` | 24.15 | 24.23 / 24.07 | 17 | 45795–45990 → 46025 / 45750–45945 → 45980 |
| 9 | `b033-line-foundation.integration.test.ts` | 21.60 | 21.03 / 22.17 | 1 | 75634 / 75580 |
| 10 | `notification-center-seed.integration.test.ts` | 19.00 | 19.42 / 18.58 | 1 | 70445 / 70391 |
| 11 | `b3-money-month.integration.test.ts` | 18.70 | 18.87 / 18.53 | 17 | 44585–44903 → 46025 / 44540–44858 → 45980 |
| 12 | `b037-line-rent-pushes.integration.test.ts` | 18.56 | 18.57 / 18.55 | 1 | 77227 / 77173 |
| 13 | `b015-off-matrix.integration.test.ts` | 17.89 | 18.05 / 17.73 | 1 | 52416 / 52371 |
| 14 | `b039-line-dispatch-pushes.integration.test.ts` | 17.77 | 17.83 / 17.72 | 1 | 76624 / 76570 |
| 15 | `b033-line-login-link.integration.test.ts` | 17.64 | 17.37 / 17.91 | 1 | 76054 / 76000 |
| 16 | `b028-parent-lock-measurement.integration.test.ts` | 17.51 | 17.63 / 17.38 | 1 | 52845 / 52798 |
| 17 | `b101-vendor-line-match.integration.test.ts` | 16.43 | 17.04 / 15.81 | 1 | 54662 / 54615 |
| 18 | `b036-owner-liff.integration.test.ts` | 16.21 | 16.00 / 16.43 | 1 | 77574 / 77520 |
| 19 | `b035-vendor-liff.integration.test.ts` | 15.80 | 16.38 / 15.22 | 1 | 76356 / 76302 |
| 20 | `mgt175-lists.integration.test.ts` | 15.13 | 15.28 / 14.98 | 8 | 51075 → 51085 / 51030 → 51040 |
| 21 | `plt59-line-join.integration.test.ts` | 14.96 | 14.88 / 15.03 | 18 | 66173–66508 → 66518 / 66119–66454 → 66464 |
| 22 | `b005-s2b-lock-order.integration.test.ts` | 13.24 | 13.32 / 13.17 | 6 | 49349–49684 → 50069 / 49304–49639 → 50024 |
| 23 | `notification-event-families.integration.test.ts` | 13.23 | 13.46 / 12.99 | 1 | 52788 / 52741 |
| 24 | `j32-full-bill-a1.integration.test.ts` | 13.21 | 12.94 / 13.48 | 2 | 51130–51195 → 51205 / 51085–51150 → 51160 |
| 25 | `notification-center.integration.test.ts` | 13.02 | 13.11 / 12.94 | 1 | 70414 / 70360 |
| 26 | `b104-vendor-b013-access.integration.test.ts` | 12.88 | 13.41 / 12.34 | 1 | 54306 / 54259 |
| 27 | `reminder-foundation.integration.test.ts` | 12.53 | 13.11 / 11.95 | 1 | 70073 / 70019 |
| 28 | `b025-document-integrity.integration.test.ts` | 12.40 | 12.30 / 12.50 | 3 | 51435–51466 → 51629 / 51390–51421 → 51584 |
| 29 | `b002-historical-upgrade.integration.test.ts` | 12.26 | 12.36 / 12.16 | 1 | 69816 / 69762 |
| 30 | `mgt172-room-invite.integration.test.ts` | 12.11 | 11.54 / 12.68 | 8 | 50908 → 51085 / 50863 → 51040 |

### Reproduction key for shared TAP invocations

Shard and invocation are zero-based within the section above. Slice the top-level duration array at these successive **counts** in sorted path order. The same boundaries fit A and B. Each row cites both batch total lines. This keeps the allocation reproducible even for generated test names.

| Shard, invocation | Case counts per file | A / B total lines |
|---|---|---|
| 0, 0 | 3, 11, 7, 3, 14, 6, 3, 22, 15, 16, 18, 9, 53, 15, 40, 1, 4 | 46025 / 45980 |
| 0, 52 | 10, 1 | 48123 / 48078 |
| 0, 56 | 12, 1, 1 | 48275 / 48230 |
| 0, 60 | 9, 16, 6, 12, 6 | 48667 / 48622 |
| 0, 71 | 5, 5, 7, 3, 8 | 49213 / 49168 |
| 0, 72 | 1, 5, 1, 4, 11, 1, 1 | 49344 / 49299 |
| 0, 73 | 68, 3, 28, 17, 2, 25 | 50069 / 50024 |
| 0, 74 | 18, 43, 6, 19, 19, 1, 1, 1 | 51085 / 51040 |
| 0, 75 | 7, 14 | 51205 / 51160 |
| 1, 0 | 20, 1, 6, 4, 3, 13, 1, 3, 15, 19, 4, 5, 10, 13, 15, 10, 9, 19, 8 | 68865 / 68811 |
| 1, 57 | 1, 16, 3, 1, 20, 6, 46 | 72999 / 72945 |
| 1, 59 | 6, 8, 15, 12 | 73704 / 73650 |
| 1, 62 | 28, 3 | 74041 / 73987 |
| 1, 63 | 10, 14 | 74514 / 74460 |
| 1, 64 | 1, 1, 1 | 74913 / 74859 |
| 2, 0 | 6, 4, 1 | 51629 / 51584 |
| 2, 35 | 13, 10 | 59673 / 59626 |
| 2, 39 | 5, 22, 1 | 61257 / 61203 |
| 2, 41 | 7, 14, 5, 7, 3 | 62776 / 62722 |
| 2, 44 | 1, 4, 2, 1, 1, 1, 9, 6, 6, 11, 3, 12, 14, 2, 15, 8, 20, 3, 17 | 64452 / 64398 |
| 2, 45 | 1, 2, 49, 9 | 64767 / 64713 |
| 2, 46 | 4, 9, 10, 18, 15, 21, 7, 1, 15, 25, 5, 5, 1, 6, 13, 32, 30, 68 | 66518 / 66464 |

### Other weights used for smoke and historical setup

Same method, units and references as above.

| File | Mean s | A / B s | Files | A / B lines |
|---|---:|---:|---:|---|
| `b002-historical-upgrade.integration.test.ts` | 12.26 | 12.36 / 12.16 | 1 | 69816 / 69762 |
| `b002-legacy-open-upgrade.integration.test.ts` | 1.71 | 1.64 / 1.78 | 1 | 69908 / 69854 |
| `b015-off-matrix.integration.test.ts` | 17.89 | 18.05 / 17.73 | 1 | 52416 / 52371 |
| `b017-custom-role-governance.integration.test.ts` | 8.01 | 8.22 / 7.80 | 1 | 52706 / 52659 |
| `b027-denial-inventory.integration.test.ts` | 2.27 | 1.99 / 2.55 | 2 | 73875–74016 → 74041 / 73821–73962 → 73987 |
| `id-migration.integration.test.ts` | 7.27 | 7.41 / 7.13 | 1 | 69552 / 69498 |
| `id-purge-historical.integration.test.ts` | 1.41 | 1.40 / 1.42 | 1 | 69923 / 69869 |
| `notification-producer-upgrade.integration.test.ts` | 2.29 | 2.36 / 2.22 | 1 | 70475 / 70421 |
| `phase0-rls-default.integration.test.ts` | 0.42 | 0.42 / 0.41 | 17 | 46000–46015 → 46025 / 45955–45970 → 45980 |
| `rls.test.ts` | 1.49 | 1.57 / 1.41 | 1 | 46122 / 46077 |
| `utility-migration.integration.test.ts` | 6.31 | 6.49 / 6.12 | 1 | 69359 / 69305 |
