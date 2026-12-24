# LINE messages right after the save (PLT-55 / G4)

**Problem.** All LINE messages except the owner's first notice waited for the daily run. A tenant could read the question about tomorrow's visit after the visit.

**Decision.** A message somebody is waiting for goes out right after the save, at any hour. There are no quiet hours. The two rent reminders stay with the daily run. Nobody gets an Email instead of these messages. While a company's LINE messages are off, its payment results keep their row for the older Email, as before. No sender takes that row: only the two rent reminders have one.

| What happened | Who is told |
|---|---|
| A payment was confirmed or refused | The payer |
| The vendor asks about a visit time | The tenant who reported the repair |
| Staff approve what is shared: a new job | The vendor |
| The tenant accepts a visit time in the app | The vendor |
| Staff record a time agreed by phone | The vendor and the tenant who reported the repair |
| The vendor picks a time inside the hours the tenant offered | The tenant who reported the repair |
| The vendor records a time agreed by phone | Nobody |
| Somebody records the time that is already agreed once more | Nobody, unless the first message wasn't sent |

## Which tenant

`app.line_now_receiver` is the one rule. Making the row, the check before each request, the closing and the staff line all ask it.

- **A visit:** whoever reported the repair, while `app.b088_lives_there` says yes. The app accepts an answer by the same rule, so nobody is asked who can't answer. It counts somebody who may live there without having signed, and a lease past its end date while the tenant stays. Nobody else on the lease gets a copy. The button must lead somewhere: the repair page shows a repair of a running lease only. So once that lease has ended (also after a renewal), was terminated or cancelled, there is no message, and staff read the line. For a time that staff agreed on the phone they read it only if they agreed it with somebody else than the reporter (`app.b088_visit_events`, written with the time by `app.b088_staff_agree`).
- **A payment result:** the payer, if the lease names them as main tenant, second signer or occupant. Also after they have moved out: whoever pays the last bill gets the result. A payer who was removed from the lease gets no message and staff read no line: they did that step themselves (possible only after the join was cancelled). With the join cancelled and the payer still on the lease, staff read the line, whether the result was saved before or after that. The result goes to the account that reported the payment (`app.line_now_reported_by`). If the contact is on another account by now, that account gets no message and staff read the line, whichever came first. For a payment that staff recorded, no account reported it, so the contact counts. A lease that was terminated early or cancelled has no payment page, and a contact that staff put away gets no message: staff read the line. A lease that has ended keeps its page. `app.line_now_opens` is the one rule for which lease opens a page. A result that still waits gets its end in the same transaction (`app.line_now_account_off`, on `contacts.user_id`), before the person's settings and connection are taken away. `app.line_now_start` first waits for a join that is being cancelled, so no request leaves for that account afterwards.
- **A handover record:** main tenant and second signer, as before.

**The way in from LINE.** LINE's entry leads only to pages on its list, which stands in `src/server/line/handoff-return.ts` and in `public/line-bootstrap.js`. A payment result without one single month names the lease and the payment only, and both lists know that form. `line-now.ts` asks the list before it sends. A page that isn't on it ends the message with `line_not_sent`, so staff read the line.

**Two running leases.** The link names the lease of a payment, or the repair. If another lease is chosen, or none is (after a sign-in with LINE), the page goes once through `/t/lease/open`, which checks the lease and chooses it. That is `tenant-landing.tsx` for a payment and `openRepairLease` for a repair. Only the reader's own running leases in the open company are searched. Somebody else's lease or repair reads the same as one that doesn't exist.

`app.line_now_writes_to` is the one place that says whether LINE is asked for an occupant. If it says no, staff read the line instead.

## One message, one end

A message is a row of `app.b120_handoff_deliveries`. Everything about it is decided in the database (`app.line_now_*`), so an older app keeps to it too. A row has exactly one end:

| End | `status` | Staff read |
|---|---|---|
| LINE accepted it. That is LINE's yes to us, not proof that the person saw it | `sent` | Nothing |
| Not sent, or LINE gave no clear answer | `withheld` with `line_not_sent`, `line_refused` or `line_unknown` | A line |
| Not meant to go out | `suppressed` with the reason | Nothing |

`app.line_now_end` is the one list that decides the end. The closing function and the staff line both use it. The first that fits counts:

1. LINE's yes is written on the place at LINE: `sent`.
2. The matter is gone, what the message asks for is done, or it is no longer this person's: silent. If only the page or the account is missing (see "Which tenant"), it is "not sent" instead.
3. The person turned the messages off: silent. The company did after the save: silent only if the row never showed a line, otherwise the line stays. For a payment result staff always read the line.
4. The row is older than this release: silent.
5. Known at the save: a switch was off, already told, already open: silent. Not on the list of allowed people or not connected to LINE: see the next table.
6. The message only informs: silent.
7. An answer from LINE was unclear: "can't confirm".
8. Otherwise, also with no page to open: "not sent". A time from a phone call without a page is silent, unless staff agreed it with somebody else.

| Not connected, or not on the list | Staff read |
|---|---|
| A payment result | A line |
| The question about a visit, a time the vendor picked, for somebody who has joined the app | A line, until the visit begins |
| The same, for somebody who hasn't joined | None: the repair page has its own sentence |
| A time staff recorded after a phone call | None: they have just spoken with the tenant |
| A message for the vendor or the owner | None |

**A payment result always reaches somebody**, unless the person said no. A payment that the collecting owner confirms or refuses sends nothing yet.

One exception, on purpose: staff close a report as the same payment that they had already recorded (`app.payment_report_same`, MGT-226). It is stored as rejected, but nothing was refused, so there is no message, no Email and no line, also when the recorded payment is taken back later. The trigger writes a message for a refused report on no bill only if the save says that it refuses this report (`app.payment_refused`, set in `rejectPayment`). Closing a report as the same payment never says so.

| At the save | The payer | Staff read |
|---|---|---|
| The company's LINE messages are on, and the payer is connected | The message | Nothing |
| On, but the payer isn't connected or isn't on the list of allowed people | Nothing by LINE | A line at once |
| Off (`line_off`) | Nothing by LINE. The result is in the app, and the row for the older Email is written | Nothing |

So turning the messages off brings that row back for new results only (`app.b120_legacy_email_allowed`). If exactly one month is known (`app.line_now_month`), the sentence names it. If the payment covers several months, or none is known, LINE and Email use the sentence without a month. A report that isn't accepted has no bills of its own. It counts for the month it stood on if that month's open bills take all of it.

**`close_at`** is the time at which a row is over at the latest. The database writes it with the row, and it is never empty. From then on every reader treats the row as ended, whether or not anybody has written the end down. After an end is written, only LINE's late yes can still change it.

| Message | `close_at` |
|---|---|
| Payment result | 24 hours after the save |
| Question about a time, confirmed time | 2 hours before the visit starts, so that staff can still call. 72 hours after the save at most |
| The same, saved less than 2 h 30 min before the start | 30 minutes after the save, never after the start |
| New job | 72 hours after sharing was approved |
| Owner approval, reopened repair, handover record | The save itself: LINE isn't asked about them yet, but the person has to do something, so staff read a line |
| Other kinds | 72 hours after the save |

The first place that led to a request makes it 23 h 45 min after that place at the latest. So no request leaves after LINE has forgotten the key.

## Who sends

1. **The save.** Triggers write the row in the save's own transaction. When it commits, `app.line_now_saved` writes every end that is certain already. A failure there never fails the save: the row stays unchecked and nothing goes out until a run has repeated the check.
2. **Right after the commit** `scheduleLineSend(source, id)` hands the work to the Worker's `waitUntil`. The person's answer doesn't wait for it. Cloudflare lets such work run for up to 30 seconds after the response ([Context, waitUntil](https://developers.cloudflare.com/workers/runtime-apis/context/)), so a message is started only in the first 8 seconds, and LINE's answer is awaited for 10 seconds at most.
3. **Every 15 minutes** `/api/cron/line-now` asks one cheap question: is anything due? If so, it closes (200 rows at most, no switch needed, never sends), then sends (25 requests at most, the nearest `close_at` first). It stops after 3 requests in a row without an answer, and leaves a LINE account after 3 account-wide "too many" in a row.
4. **The daily run** does the same work once more.

Two of them run inside a person's save (`app.line_now_overtaken`, `app.line_now_of`). They start from what was saved, one payment or one repair, and read a few rows however many messages wait. So do the check before a request (`app.line_now_prepare`), the staff line (`app.line_now_staff_note`) and the words of a message (`app.b129_handoff_labels`): they look up the message, the payment or the repair by its own number and compare the company after that. The others read the open rows through `app.line_now_waiting`. It starts from the open rows and finds each one's person and event by its number, one after the other. The work grows with the number of open rows, whatever the statistics of the tables say.

Before each request the row is locked, checked again and given a place in the limits. The request has the row's own key (`X-Line-Retry-Key`), so the save, the run and the daily run together send one message ([Retrying a request](https://developers.line.biz/en/docs/messaging-api/retrying-api-request/)).

| LINE's answer | What happens |
|---|---|
| 2xx, or 409 (LINE has it already) | `sent`, also if the answer arrives after the row was closed |
| 429 | LINE didn't take it. The place is given back, and the next run asks again. Two texts are about the account, any other 429 is about this person |
| Any other 4xx | The row ends at once with "not sent", or "can't confirm" after an unclear answer |
| 5xx, no answer, anything else | Unclear. The same request is made again about 15 minutes, 1, 4, 12 and 23 hours after the first one |

**A repeat is exactly the first request.** Its text and LINE address are kept encrypted in `app.line_now_texts` until the end is written or the connection ends, and for 24 hours at most.

## The same time twice

Two records of a visit are the same when time, job and person are the same. Their number never counts. A person is told again only if a different time, a cancellation or a reopening was recorded since they were last told. That is for good: it is read from the history, not from today's state.

## Switches

The database can't see the Worker's switches. So the app says at the start of every transaction that writes whether they are on (`src/server/tx-settings.ts`). The database adds the company's and the platform's own switches when the row is made, and keeps the answer on the row (`line_switch`). So the switches count as they were at the save, also when a run is the first to look at the row. A row that is made while a switch is off, or by a transaction that says nothing, ends without a line and is never sent later. A setting that is missing isn't a switch: then the row is held back, and staff read the line.

If one of the platform's switches goes off while a row waits, the row stays open until `close_at`, and staff read the line after the next run. It goes out if the switch comes back in time.

## What staff read (PLT-55-AC16, AC16c)

`app.line_now_staff_note` names what a tenant, owner or vendor didn't get (`refused`) or may not have got (`unclear`). A written end is read as it stands, whatever a switch or the connection says today. The reason stays in the database. A company that doesn't use LINE never reads a line, and there is none about somebody who said no. Maintenance staff read neither the owner's line nor the owner's name. No line is in an answer to a tenant, owner or vendor.

## A limit for one day

`platform_settings.line_push.daily_limit` (a whole number, 0 to 9999) refuses every message above that number on one day in Taipei, for all kinds of LINE messages together. No value means no daily limit, so it must be set before LINE is switched on anywhere. A value that can't be read refuses everything. A place that is given back on the same day counts no more.

## Going back to the older app

1. Nothing waits for ever and nothing is sent late. Staff don't see the lines there.
2. The older app doesn't say our switch, so every new row ends silently. It sends none of these messages by LINE. People see them in the app. The migration goes before the app, so the same holds for the minutes in between.
3. Run `SELECT app.line_now_close();` once by hand after going back, and again a day later. It writes the ends down, gives unused places back and deletes the stored texts. Without it, a place that was reserved but never used stays counted for that month, and stored texts stay, encrypted, until the newer app runs.
