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
- **Cut off before anything was reserved:** the daily run sends the message. Its notice may be older than the five minutes a send may take, so `app.b120_notice_restart` gives it a new start. It does this only for a message without a reservation.
- **Cut off after the reservation:** nobody knows whether LINE took it. The next run repeats the same request with the same `X-Line-Retry-Key`, as before. LINE keeps the key for 24 hours and answers 409 when it already took the message ([Retrying a request](https://developers.line.biz/en/docs/messaging-api/retrying-api-request/)).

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

## Rollback

Turn off the platform row `line_push`: nothing is sent, at once or daily. An older Worker works with the new database: it doesn't call the new functions, and the daily run sends what waits. Only messages of the two new kinds stay unsent there, because it doesn't ask for them.
