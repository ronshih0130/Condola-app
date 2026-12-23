# LINE messages right after the save (PLT-55 / G4)

**Problem.** All LINE messages except the owner's first notice waited for the daily run. A tenant could read the question about tomorrow's visit after the visit.

**Decision.** A message somebody is waiting for goes out right after the save, at any hour. There are no quiet hours. The two rent reminders stay with the daily run.

| What happened | Who is told |
|---|---|
| A payment was confirmed or refused | The payer |
| The vendor asks about a visit time | The tenant |
| Staff approve what is shared: a new job | The vendor |
| The tenant accepts a visit time in the app | The vendor |
| Staff record a time agreed by phone | The vendor and the tenant |
| The vendor picks a time inside the hours the tenant offered | The tenant |
| The vendor records a time agreed by phone | Nobody |
| Somebody records the time that is already agreed once more | Nobody, unless the first message wasn't sent |

The owner's first notice already went out at once and is unchanged.

## How it works

1. **The row** is written in the transaction of the save, by triggers. If the save fails, there is no message. If LINE fails, the save stands.
2. **After the commit** `scheduleLineSend(source, id)` hands the work to the Worker's `waitUntil`. The person's answer doesn't wait for it.
3. **`app.b120_line_of`** returns the waiting messages of that one payment, job or visit time that nobody has tried yet. It finds the company itself and checks the same switches as the daily run.
4. **The sending** is the daily run's own code: the same last check, limits, reservation and retry key.
5. **What isn't sent** stays waiting, and the daily run sends it.

## What "at once" means

- Cloudflare lets work run for up to 30 seconds after the response and then cancels it ([Context, waitUntil](https://developers.cloudflare.com/workers/runtime-apis/context/)).
- A message is started only in the first 8 seconds after the save. LINE's answer is awaited for 10 seconds at most.
- **Cut off before anything was reserved:** the daily run sends the message. The five minutes other notices have for their first try don't apply here.
- **No clear answer (429, 5xx, no answer, or cut off after the reservation):** nobody knows whether LINE took it. A person with an Email address gets one Email from the daily run, as before. These Emails exist only in Chinese, so somebody who reads English counts as having no address. For everybody else the reservation stays open for 23 hours and 59 minutes, and the daily run repeats the same request with the same `X-Line-Retry-Key`, three tries at most. LINE keeps the key for 24 hours and answers 409 when it already took the message ([Retrying a request](https://developers.line.biz/en/docs/messaging-api/retrying-api-request/)).

- **Still no clear answer when the key ends, and no Email address:** the row is closed as `withheld / line_unknown`. LINE may have the message, so it isn't sent again. A message LINE refused, for somebody without an Email address, is closed as `withheld / line_refused`.

The sending after the save and the daily run take the same lock and share one reservation for each message, so both together send it once.

## Messages that aren't needed any more

Read again right before the first try and when the daily run picks a message up. The row is closed as `suppressed / not_needed`: not sent, not failed.

| Message | Not needed when |
|---|---|
| Payment result | The payment's state changed since |
| Question about a time | It was answered (in the app, by a roommate, or by staff on the phone), a newer question took its place, or the repair was closed or reopened |
| New job | The job went to somebody else or was cancelled |
| Confirmed time | The time was changed or taken back, the visit is over, or the job or repair ended. After a change only the newest time is sent |

A message with a reservation is never closed this way: LINE may already have it.

## What staff read (PLT-55-AC16)

`app.b120_staff_note` names the payment results and agreed visit times that a tenant without an Email address didn't get (`refused`) or may not have got (`unclear`). `refused` also covers a tenant who is connected but can't be written to. The reason stays in the database. The staff pages show the adopted sentence under the payment's result or the agreed time. There is no sentence for somebody who said no: a link with a date of consent and the messages off, or the setting for results turned off. A link without a date of consent was never asked, so it counts as not answered. A message that only waits for a free place in the limit shows nothing.

## Limits

- **Age.** A payment result is sent for 25 hours at most, then closed as `suppressed / too_old`. So switching LINE on, or linking later, never sends old results. It is one hour more than a day because the daily run isn't exact to the minute: every message meets one run. The repair messages keep their 72 hours.
- **A day.** `platform_settings.line_push.daily_limit` (a whole number, 0 to 9999) refuses every message above that number on one day in Taipei, for all kinds of LINE messages together. A refused message waits or goes by Email, as with the monthly limit. No value means no daily limit, so the value must be set before LINE is switched on anywhere. A value that can't be read refuses everything. A second try of the same message isn't counted again.

## Rollback

Turn off the platform row `line_push`: nothing is sent, at once or daily. An older Worker works with the new database: it doesn't call the new functions, and the daily run sends what waits. Only messages of the two new kinds stay unsent there, because it doesn't ask for them.
