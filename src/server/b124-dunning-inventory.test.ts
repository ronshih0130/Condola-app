// B-124 S1 tripwire (design note r5 §5.5, OQ-5): the automatic dunning paths B-124 reviewed are the
// only ones wired. The cron route runs exactly the three runners; the delivery runner has one runtime
// caller, limited to the two rent reminders (its move-out check is app.b037_event_reason); no LINE rent-push
// runner has one; legacy email_log claims come only from reminders.ts (and auth.ts for
// password resets). Wiring a new runner fails here, so it must add its own move-out check and say
// so with a `Spec-Change:` line.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

const root = join(__dirname, "..", "..");
function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) files(p, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.(test|spec)\.(ts|tsx|mjs|js)$/.test(name)) out.push(p);
  }
  return out;
}
const sources = [...files(join(root, "src")), ...files(join(root, "scripts")), join(root, "custom-worker.mjs")]
  .map((p) => ({ path: relative(root, p), text: readFileSync(p, "utf8") }));
const callers = (name: string, definedIn: string) =>
  sources.filter((s) => s.path !== definedIn && new RegExp(`\\b${name}\\s*\\(`).test(s.text)).map((s) => s.path);

test("B-124 tripwire: the reminders cron route runs exactly the three reviewed runners, the tenant mail before the older ones", () => {
  const route = readFileSync(join(root, "src/app/api/cron/reminders/route.ts"), "utf8");
  assert.deepEqual([...route.matchAll(/await\s+(run\w+)\(/g)].map((m) => m[1]), ["runLocalRentReminders", "runRentReminderMail", "runDueReminders"]);
});

test("B-124 tripwire: one limited runtime caller of the delivery runner and none of the LINE rent-push runners", () => {
  // Spec-Change: rent reminder mail (Ron 2026-12-22). Before: no caller at all.
  assert.deepEqual(callers("runDeliveryAttempts", "src/server/notification-delivery.ts"), ["src/server/rent-reminder-mail.ts"]);
  const caller = readFileSync(join(root, "src/server/rent-reminder-mail.ts"), "utf8");
  assert.deepEqual([...caller.matchAll(/runDeliveryAttempts\((.*)\);/g)].map((m) => m[1]), ['org, counted, most, { only: "b136_rent", adapterTimeoutMs: MAIL_TIMEOUT_MS, mayClaim }']);
  assert.deepEqual(callers("runRentReminderMail", "src/server/rent-reminder-mail.ts"), ["src/app/api/cron/reminders/route.ts"]);
  for (const name of ["runLineRentPushes", "claimRentPushes", "dispatchRentPush"]) {
    assert.deepEqual(callers(name, "src/server/line/rent-pushes.ts"), [], name);
  }
});

test("B-124 tripwire: email_log claims are written only by the legacy reminder store and password resets", () => {
  const writers = sources.filter((s) => /INSERT\s+INTO\s+(public\.)?email_log/i.test(s.text)).map((s) => s.path).sort();
  assert.deepEqual(writers, ["src/server/auth.ts", "src/server/reminders.ts"]);
});
