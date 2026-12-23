# LINE friend check and add-friend option (PLT-55)

**Problem.** A message goes out only to somebody who is a friend of the official account. The app learned that only from LINE's follow and unfollow events, and it keeps those only for a person who is already linked. Who added the account before joining stayed "not a friend" for good.

A second gap had the same effect. When LINE answers in the browser and the person joins in the next request, the server no longer had the address to send to.

**Decision (Ron, hub #799).** The LINE sign-in may ask for `profile`, only to read LINE Login's friendship status.

## What LINE documents (read 2026-12-23)

- [Get friendship status](https://developers.line.biz/en/reference/line-login/#get-friendship-status), `GET https://api.line.me/friendship/v1/status`, answers `friendFlag` true or false. It needs an access token with `profile` and the official account linked to the LINE Login channel.
- With `profile`, LINE's ID token also carries name and picture.
- [Add friend option](https://developers.line.biz/en/docs/line-login/link-a-bot/): `bot_prompt=normal` adds the option to LINE's consent screen.
- The Messaging API's profile call isn't used. It answers 200 for somebody who only wrote to the account, and LINE stops delivering to them after 7 days. A push to them still gets 200 ([Send push message](https://developers.line.biz/en/reference/messaging-api/#send-push-message)).

## What the server does

1. **Permissions.** `src/lib/line-permissions.ts` lists what the app asks LINE for, for each kind of person. The server and the invitation page's own check both read it. Signing a contract with LINE asks for `openid` only, as before.
2. **Question.** After LINE's answer has been checked and saved, the server asks for the friendship status once, with the access token of this very sign-in. It asks after the commit and after the response, 3 seconds at most. The token is only in memory.
3. **Answer.** Yes or no and the date. A linked person gets it at once, in every company on this LINE channel whose switch is on. For an invitation it waits on the sign-in's own row and is applied in the join.
4. **No clear answer** (an error, a slow answer, no link in LINE's console): nothing changes, and nobody counts as a friend.
5. **The newest counts.** An unfollow or follow event, or the next sign-in, can turn a yes into a no and back. An event that comes in while LINE answers wins. So does an event between LINE's answer and the join: `app.line_friend_event` puts it on the row of the sign-in that waits, before the webhook records it as usual. On a database without the check (the migration is applied first, so this is only a safeguard) the webhook records its events as before, and for signing in and the entry page the check is off. With the switch off, events touch no waiting sign-in and wait for none. If one person's events can't be saved, the other people's in the same delivery are, and LINE sends the delivery again.
6. **Address.** After LINE's answer to an invitation the browser gets the address sealed in an HttpOnly cookie for 15 minutes. It uses the same key and binding as the stored address. The join opens it only when it belongs to the person LINE confirmed.

Name, picture and status message are never read. The token check takes only the account, the time and the sign-in's own values.

## Inside LINE

A page opened inside LINE brings only an ID token. It proves who the person is, but the server can't ask LINE about friendship with it. So there the page asks LINE itself, with the LIFF SDK's `getFriendship()`, and sends only yes or no to `/api/line/friendship`.

- **Beside the sign-in.** The page asks once LINE has signed the person in, and waits 3 seconds at most. A page with a form asks when the form is sent, not when it opens. Joining and signing in don't wait for it. An error, a missing permission or a slow answer sends nothing.
- **What the server takes.** A real `true` or `false` and the time since the question, with the ID token of the person whose sign-in this browser holds, while the company's switch is on. It counts in the company of that sign-in only. No time, a negative or impossible one, or more than ten seconds: the answer is dropped.
- **The shared identity.** All companies on the channel share one LINE identity, and a message needs a yes there and on the company's own link. Only LINE's events put a no on the identity. A yes from LINE or from the page opens it, and no other company's link changes. A company that this person joins later starts with a yes only from LINE itself: its newest event, or its newest answer to the server. A page's yes stays in its own company.
- **Events win.** The answer is dated one minute before the question. A block that LINE reported since then, or reports later, stays. The minute covers the answer's way to the server.
- **It can be wrong.** The page's answer isn't proof. A person can at worst say something wrong about themselves. See below for what happens then.
- `getProfile()` is never called. A LIFF app without `profile` works as before.

## Somebody said yes and isn't a friend

LINE answers such a push with 200, as for a friend, and nobody receives it. So our side records it as sent, which means "LINE accepted it" and not "it arrived". No staff page says it arrived. The notification list reads 「服務商已受理（不代表已送達）」, and the tenant's page reads 「已發送提醒（LINE）」 for a rent reminder.

- **Rent reminders:** the mail is planned for everybody with an address, whether LINE is used or not. So the person still gets it.
- **Everything else:** a mail goes out only when LINE can't be used. LINE took the message, so no mail goes out.

## Old and new pages

The invitation page on a phone checks LINE's address itself. The new page says in a request header that it knows the full list. Without the header the server asks for `openid` only and leaves out the add-friend option. The new page accepts both, so it also works with an older server.

## Switches

`line_friend_check`, off: the platform row (`enabled`, `allowed_org_ids`) and the company's own flag. While it is off the sign-in asks for `openid` only. `prompt: true` in the platform row also adds `bot_prompt=normal`, for invitations only.

The add-friend setting of the LIFF app is separate and applies inside LINE only.

## Rollback

Turn the platform row off: no `profile`, no question, no cookie, and LINE's address is as before. The sealed cookie ends by itself. The columns and functions can stay.
