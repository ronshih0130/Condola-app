# LINE friend check and add-friend option (PLT-55)

> **Not to be released with the profile call.** LINE answers a push with 200 even when the person never gets it (see "Why the profile call isn't enough"), so the app would show "sent" for a message that never arrives. The question is to move to LINE Login's friendship status, once the extra permission is decided. The switch stays off.

**Problem.** A message goes out only to somebody who is a friend of the official account. The app learned that only from LINE's follow and unfollow events, and it keeps those only for a person who is already linked. Who added the account before joining stayed "not a friend" for good.

A second gap had the same effect. When LINE answers in the browser and the person joins in the next request, the server no longer had the address to send to.

## What LINE documents (read 2026-12-23)

[Get profile](https://developers.line.biz/en/reference/messaging-api/#get-profile), `GET https://api.line.me/v2/bot/profile/{userId}` with the official account's channel access token:

| Person | Answer |
| --- | --- |
| Friend | 200 with `userId` and `displayName` |
| Not a friend, never wrote to the account | 404 |
| Not a friend, but wrote to the account | 200 |
| Blocked the account | 404: "can't get the profile information of a user who has blocked" it |
| Never agreed that LINE shares the profile, or no such person | 404 |

- So 404 has several meanings, and 200 has one exception. LINE delivers a push to somebody who only wrote for 7 days after their message ([Send push message](https://developers.line.biz/en/reference/messaging-api/#send-push-message)).
- The endpoint needs no link between the LINE Login channel and the official account.
- The other way, [friendship status](https://developers.line.biz/en/reference/line-login/#get-friendship-status), is exact, but needs that link and the `profile` scope. The app asks for `openid` only.
- [Add friend option](https://developers.line.biz/en/docs/line-login/link-a-bot/): `bot_prompt=normal` adds the option to LINE's consent screen. LINE describes it for a channel that is linked to an official account, and doesn't say what happens without the link.

## What the server does

1. **Address.** After LINE's answer to an invitation the browser gets the address sealed in an HttpOnly cookie for 15 minutes. It uses the same key and binding as the stored address. The join opens it only when it belongs to the person LINE confirmed. Nothing is added to the pending flow in the database.
2. **Question.** After a join or a LINE sign-in has committed, if the person is linked and not known as a friend, the server asks LINE once, after the response. Limit 3 seconds. No message is sent.
3. **Yes** (200 with the same `userId`): the identity and its links are marked as a friend, with the time taken before the question, and the address is kept. An unfollow event that is newer wins.
4. **Anything else** changes nothing: no "not a friend" is written from a 404. The next sign-in asks again, and a later follow event counts as before.

The day of the yes is kept in `line_answered_at`, apart from `friend_state_at`, which follow events also set.

**Why the profile call isn't enough.** Somebody who isn't a friend but wrote to the account also gets a 200, and LINE delivers to them for only 7 days after that message. Later pushes fail unseen: for people who haven't added the account or who blocked it, "status code `200` will be returned, but the users won't receive the message" ([Send push message](https://developers.line.biz/en/reference/messaging-api/#send-push-message)).

## Switches

`line_friend_check`, off: the platform row (`enabled`, `allowed_org_ids`) and the company's own flag. `prompt: true` in the platform row also adds `bot_prompt=normal`, for invitations only. Keep `prompt` off where the official account isn't linked in LINE's console: the check works without it.

| Console | `prompt` | Result |
| --- | --- | --- |
| Not linked | off | The check finds everybody who is already a friend |
| Linked | on | LINE also offers to add the account |

The add-friend setting of the LIFF app is separate and applies inside LINE only.

## Rollback

Turn the platform row off: no question, no cookie, and LINE's address is as before. The sealed cookie ends by itself. The three functions can stay.
