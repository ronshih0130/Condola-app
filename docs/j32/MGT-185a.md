# MGT-185a part 1 deposit hold

- MGT-169-AC6 Q6. Given a void or written-off invoice, restoring its historical lines leaves it stopped. The planner still shows an unresolved first deposit as pending. On a held lease, correcting an existing line without increasing its charge is allowed. Adding, moving or increasing a live deposit and promoting a draft that contains one remain blocked.
- MGT-170 C1 and MGT-185a D. A linked renewal always qualifies. Within one organization and unit, with at least one matching primary tenant or co-tenant in either role on each lease, an unlinked lease qualifies if it starts during the earlier signed or imported lease or within 30 days after it ends. With an unrelated tenant and no link, staff can preview a new draft's first invoice and issue it on activation. A previously deducted electricity period stays excluded.
- MGT-185a A/E and MGT-157-AC8/11. Given a covered zero-deposit lease, an issued rent bill marks it billed. When an authorized user voids that unpaid bill through the lease-end writer, utility history alone leaves the stamp covered. Ended leases stay off the warning list.
- MGT-185a B/F. Check both billing switches for the selected organization in the caller's transaction. A single disabled switch preserves ordinary signing and billing.

## Late evidence and warning limits

- MGT-185a D / AC5. Given two leases entered in either order, when the earlier lease becomes signed, imported or otherwise qualifies, then the later lease gets the same protection as at cutover. Compare containing units, including changes between rooms and whole units. Match contact ID, nonempty phone or normalized nonempty name. Occupants and guarantors alone do not count. Actual departure takes precedence over contractual end. Day 30 qualifies and day 31 does not, except for a continuing holdover.
- MGT-185a AC1/4/11. Given a busy later lease, when evidence wins the race, then activation still succeeds without a move-in bill and monthly issue rejects a stale digest before charging. An already sent signature can finish. A recorded decision or issued deposit is never reopened by later evidence. A prepared draft still needs protection against promotion.
- MGT-185a AC7. Given more eligible warnings than the page limit, show the full count and a deterministic first page of names on both previews.
- MGT-185a D. Given a lease cancelled before everyone signed, when a new one is made for the same tenant and unit, then the cancelled lease does not count. The new lease signs in the app and gets its first bill with rent and deposit.
- MGT-185a D / AC7. Given two different people with one name in one unit, the later lease is held. Staff open its deposit tab (「查看租約」 in the bill preview), press 「記錄收到押金」, fill 收到日期 and 金額, and press 「儲存」 once the deposit is collected. Only that lease becomes covered. Its deposit is not billed, and it is still signed on paper in part 1.
- MGT-185a AC6. Given an older server with both switches on, when it attempts a held move-in invoice, then the entire activation transaction must roll back. Retrying with a compatible server can complete the same operation once.

## Classification and concurrency

The trigger records evidence even with billing disabled. Live enforcement requires both `billing_previews` and `full_bill_v1`. A prior lease must start strictly earlier and be uncancelled. Evidence includes a signature date, completed or imported signing, a current paper contract or a signed PDF. Re-evaluate after changes to either lease's dates, status, target or tenant parties. The target guard derives the containing unit before the stamp runs. Imports can insert all lease rows first and their parties later.

New evidence can stamp only a null decision without an issued deposit. Existing pending, covered and billed rows stay on their normal receipt and invoice lifecycle. A draft deposit still needs protection against promotion. Voiding a bill follows the existing void rules. The cutover also keeps the independent local-day and unanswered-bill checks.

### Locks in acquisition order

The unit key below is the transaction advisory lock on `hashtextextended('mgt185a:' || unit_id::text, 0)`. Unit IDs are unique. Archive ancestry means shared advisory locks on property, unit and optional room in that order. All issue paths use READ COMMITTED. The statement following a lock wait reads the newly committed facts.

| Writer | Locks and decision |
|---|---|
| E-sign completion | Organization row SHARE → ancestry → lease, case and version FOR UPDATE → signature image → unit key → refresh own lease before choosing the activation audit and saving the version. An ordinary activation reuses those locks at move-in. |
| Paper v3 | Organization SHARE → ancestry → request key → organization SHARE again → lease and sorted staged files FOR UPDATE → admission and authority locks → contract insert takes unit key → activation and move-in. |
| Legacy paper and click-to-sign | Organization scope and caller checks → ancestry for activation → lease FOR UPDATE. The PDF insert or lease signing update takes the unit key. Legacy paper writes the signature rows after storing the file. Click-to-sign writes its signature before updating the lease. |
| Import and evidence edits | Import takes its organization import key and shared ancestry of reused targets before inserts. Evidence triggers use the writer's source row, then the unit key. Eligible leases are locked in ascending start date and ID with FOR UPDATE SKIP LOCKED. Only the stamp column is updated. There is no recursive evidence trigger on that column. |
| Move-in | Own lease FOR UPDATE → unit key → new statement to classify a null stamp. A held activation returns no invoice. Otherwise take any utility run keys in order, utility unit key if needed, then organization invoice sequence. |
| Full monthly | Scope and authority checks → request key → monthly lease key → unit key → ordered utility run keys → utility unit → ordered allocation rows → invoice sequence. After rechecking authority and flags, lock the unchanged target lease FOR UPDATE SKIP LOCKED. A busy or moved lease returns a conflict. Reclassify, replan and compare the digest before inserting anything financial. |
| Rent-only monthly | Enabled only outside full billing. Request key → monthly lease key → admitted lease FOR UPDATE SKIP LOCKED before the invoice sequence. It can issue only rent. The lease lock protects its deferred stamp. |
| Other invoice writes | A deposit line locks its invoice first. The guard uses lease SHARE NOWAIT and a unit try-lock. Contention requires a new transaction (55P03 or 40001). The normal writers already hold both locks. |

The stamp never waits for a monthly key. The earlier signer skips a busy successor, so its warning can lag until the next refresh or issue attempt. A waiting issuer sees committed evidence after acquiring the unit key. An old preview then conflicts, including when only the digest changed. Refresh the preview before resubmitting. If issue acquires the key first, evidence waits for issue to finish and cannot reopen an issued deposit. An earlier record added after a charge cannot retroactively prevent it.

### Check and bill are one step

A writer that records earlier evidence takes the unit key after its own row and keeps it to COMMIT. Every writer that can charge a deposit takes the same key, starts a new statement, checks, inserts the bill and keeps the key to COMMIT. READ COMMITTED alone would miss an uncommitted row. The key makes the second writer wait.

| Order | What waits | Result |
|---|---|---|
| Evidence, then monthly bill | The bill, on the unit key | Conflict. The refreshed preview shows the hold |
| Evidence, then move-in bill | The bill, on its own lease row, which the evidence has just stamped. If the stamp was skipped, on the unit key | Activation without a bill |
| Bill, then evidence | The evidence, on the unit key | The bill keeps its deposit. No hold |

A contact's phone or name edit takes no key. It can only affect whether two tenants look the same, and the next bill checks again.

### A deposit bill that already exists

- Later evidence never changes an issued bill or its postings, and sets no hold. **Known gap in part 1:** no page tells staff that this deposit may be a second charge.
- On a running lease there is no way to take the deposit off an unpaid bill. 「不再收這筆」 on 收款 (`/m/rent`) stops a whole bill, not one line. It needs the `lease_end_invoices` switch, an ended or moved-out lease, and an admin or manager with `leases.edit`. A bill with any payment can only be written off.
- After such a void, any later deposit line on that lease meets the hold again. The database checks this when the bill is made. A write-off still counts as issued.

### Cost

`mgt185a_unit_history(org_id, unit_id, start_date, id)` supports the earlier range and ordered successor scan. The existing unique party index starts with lease ID. Contacts use primary keys, paper evidence uses lease indexes, and bill lookups use the lease and invoice indexes. Matching compares tenant pairs within the unit, including across rooms. A common normalized name can prompt an extra review. For thousands of leases spread over units, a refresh searches one unit's history. A dense unit with N leases can still require O(N²) lease comparisons per refresh or backfill of that unit, multiplied by tenant pairs. Bulk updates can repeat that work and retain advisory keys until commit. Measure dense histories and migration time on a disposable clone before release. The warning query counts every eligible row in the organization before limiting the response to 2,000 names ordered by place and ID. Full billing reads warnings again after issue.

## Release and server rollback

1. Verify the migration and undo hashes below. On a disposable clone, run the MGT-185a integration suite, including old-writer refusals, two-session contention and undo/reapply. Check function privileges and both planners. Keep the current switch settings. Switching either off allows ordinary deposit billing.
2. Prepare the compatible server with no traffic. Pause and drain signing, paper recording, imports, lease and party edits, and invoice writers including background work. Apply the pinned migration first. The new server reads the new column. An older server can fail a held activation during this interval.
3. Verify the backfill and function pins, move traffic to the compatible server and drain old instances. Check a held paper activation and an already-sent final signature, a rent-only held first bill, and an unrelated tenant's ordinary deposit. Resume writers only on the compatible version.
4. For a server rollback, pause and drain those writers again, revert traffic and keep the schema and guards in place. Keep affected operations paused until a compatible build is restored. Fix database issues forward. The undo script is for an isolated rehearsal or separately approved emergency with writers stopped. It drops the stamp and restores the pinned functions. Keep writes paused through reapplication and verification.

With both switches on, the old writer attempts a move-in header and gets SQLSTATE 23514 (`Deposit hold`). This is a transaction refusal. Automatic retries on the old version will keep failing. The transaction includes the activation, signatures, final document, usage, thread, audit, invoice and ledger. A previously staged file belongs to an earlier transaction and should remain staged. After upgrade, recheck the lease, retry the same recording request and staged IDs if still valid, or retry the outstanding final signature. Verify one activation and no move-in invoice or rent notice. The regression fixture models the old application decision by suppressing only its hold flag read while retaining both database switches and all real writes.

Dropping a deposit line in a trigger would leave the old writer posting the original total and deposit ledger entry. Rejecting the header avoids that inconsistency. A rent-only move-in needs a coordinated change to planning, posting and completion evidence.

### Way back

The exact SQL is `scripts/rollback/20261231234960_mgt185a_deposit_hold.sql`, with the hash below. It restores the four earlier function bodies (`app.j32_full_bill_plan`, `app.j32_full_bill_plans`, `app.j32_full_bill_issue`, `app.j32_plan_row`), drops every MGT-185a trigger, function and index, and drops `leases.deposit_hold`. It stops without changing anything if one of the four bodies is not the one this migration installed. Prefer the server rollback in step 4. Use this only when the schema itself must go.

1. Stop signing, paper recording, imports, lease edits and all billing. Move traffic to the previous server and drain the new one, which reads the dropped column.
2. Save the list of protected leases. After the undo, the previous server charges their full deposit on the next bill:

   ```sql
   SELECT org_id, id AS lease_id, deposit_hold FROM public.leases
   WHERE deposit_hold IN ('pending','covered') ORDER BY org_id, id;
   ```

3. Run the script as the migration owner. It is one transaction:

   ```sh
   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f scripts/rollback/20261231234960_mgt185a_deposit_hold.sql
   ```

4. Check the four bodies, then remove this version from the migration history so that it can be applied again:

   ```sql
   SELECT proname, md5(prosrc) FROM pg_proc
   WHERE pronamespace='app'::regnamespace
     AND proname IN ('j32_full_bill_issue','j32_full_bill_plan','j32_full_bill_plans','j32_plan_row') ORDER BY proname;
   -- j32_full_bill_issue  0b27abfcf75a52a8cc88e7451a82ab02
   -- j32_full_bill_plan   c2f3fe6088c9efd4929588c3e1af065b
   -- j32_full_bill_plans  1819d4ea9fbbd5764584758d69c59799
   -- j32_plan_row         45af54890812eaec2edf80f532c5411f
   DELETE FROM condola_ops.schema_migrations WHERE filename='20261231234960_mgt185a_deposit_hold.sql';
   ```

5. Before writers resume, settle the deposits from step 2. Until then, issue no monthly bill for those leases and record no paper or signature on the unsigned ones. Each of these charges the deposit.

Applying the migration again rebuilds the hold from the leases and bills. A deposit billed in between is not asked about again. The integration test "way back" covers apply, undo, the previous monthly, paper and signature writers, and reapply.

### SHA-256

- Migration `20261231234960_mgt185a_deposit_hold.sql` — `1f10650674e7ecb0c6602ea8ecc72c26aaef5dcc3a7e49510f1d5464cef6f4cc`
- Undo `scripts/rollback/20261231234960_mgt185a_deposit_hold.sql` — `a2fa9b95c394a453ef9c4ddbb0a9e3b27c1940f823093dbe86f476ca4063add7`
