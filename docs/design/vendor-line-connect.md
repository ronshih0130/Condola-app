# A vendor connects LINE from the job page (VEN-33)

**Problem.** A vendor can connect LINE today only to open the workbench. Somebody who just wants the next job in LINE has no reason to look there, and no short way. And whoever holds a forwarded job link could connect a wrong account, with no way for the company to undo it.

**Decision (Ron, hub #791).** Once a job is accepted, its page offers 「用 LINE 接收通知」. LINE is opened once, then one page with two boxes, then back to the job. Staff are told, and an administrator can cancel the connection.

## The way

1. **Offer.** Shown after 「接下工單」, when the company sends vendors LINE messages and nobody is connected for this vendor. It is an outline button, never the main one. The link's holder is all the page knows, so it says nothing about who is connected. If somebody already is, it reads 「此廠商已連結 LINE」 and names the company to call.
2. **LINE.** The visit to LINE keeps the job it started from and what it was for (`ven33_purpose` on `app.b035_vendor_flows`): `connect` or `settings`. The way back comes only from there, never from the address.
3. **Can it be connected?** After LINE's answer the server tries the connection in the database and undoes it. If it can't work, the vendor returns to the job with one neutral sentence that names no company and no reason.
4. **Agreement.** `/v/connect` shows both boxes, nothing ticked. **Nothing is written before 「同意並開啟」**: no account, no connection, no address. Only the visit's own row exists, as for every visit to LINE. Until then the address waits, sealed, in this browser's cookie for 15 minutes. Closing the page, going back and an expired visit leave nothing behind.
5. **Connected.** One transaction makes the account without a password, the connection, both consents with their versions, and the notice for staff. If the vendor has other open jobs, VEN-31's list follows, with 「這不是我的」. The workbench isn't opened and isn't needed.

「通知設定」 on the job page is the second use of the same visit. It signs in to a connection that exists and never makes one.

## Friend or not

The job page promises messages only when LINE's own word says that the vendor is a friend of the official account. "Not known" isn't called "not a friend": then only the button 「加入好友」 shows. A page's own yes from an earlier connection doesn't count for the next one (`app.line_friend_proven`). It works with LINE's follow events alone too. Then somebody who added the account before connecting stays "not known" until the next event.

## The wrong person

- The bell tells staff who may open one of this vendor's repairs, and leads to the vendor's page `/m/vendors/[id]`: name, phone, since when LINE is connected.
- 「取消 LINE 連結」 is for administrators. The button is hidden from everybody else, and the server and the database check again (`app.b135b_admit_admin`).
- **Cancelling is one transaction** (`app.ven33_cancel`): the connection, its LINE address, the account it made with all its sessions, its jobs and the person's own switches end. A waiting message is dropped, and staff read that it wasn't sent, because the vendor still has to know. An account that existed before stays and only loses this LINE. A message that is being sent at that moment is skipped, not waited for: the sender checks the connection again before it asks LINE.
- Links already sent go on working. The vendor's page then lists the open repairs, where staff can turn a link off.
- A link made before the cancel never offers to connect again. A link sent afterwards does, also to another LINE account. A cancelled connection no longer blocks the person or the vendor from connecting where it is right.

## When a message may go out

- **The link has to open.** Every sender asks `app.b120_recipient_current` right before it sends, by LINE and by Email. For a vendor it now also asks whether the company's `vendor_link` is in effect (`app.ven33_links_open`: the company's switch, ours, and the company on our list). So it covers a new job, a confirmed time, a reopened repair and a recorded acceptance, and a message that was written before the switch went off. The bell isn't sent and doesn't ask.
- While `vendor_link` is off, the message is held and staff read at once that it wasn't sent. If the link opens again within its time, it goes out and the line goes away.
- PLT-55-AC16a: the repair page also says when the vendor doesn't know the confirmed visit time. The tenant's line comes first if both are missing.

## Limits

- One LINE account can't be a vendor and another role, and not a vendor of two companies. Both get the neutral sentence of step 3.
- Somebody who holds the link can connect before the real vendor does. That is why staff are asked to check, and why cancelling exists.

## Database

Migration `20261231235815`. One new table, `app.ven33_connections`, without any grant. New functions are callable by the service only, or by nobody. Existing functions change in exact places, or the migration stops. The app needs the migration first. `scripts/rollback/20261231235815_ven33_vendor_line_connect.sql` gives them their former texts back and keeps what was written.
