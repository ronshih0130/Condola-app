import { randomUUID } from "node:crypto";

type Cleanup = { after(cleanup: () => void): void };

/** Explicit production semantics for tests of otherwise forbidden kinds, with fake providers only. */
export function productionMailFixture(t: Cleanup) {
  const saved = process.env.CONDOLA_ENV;
  process.env.CONDOLA_ENV = "production";
  t.after(() => {
    if (saved === undefined) delete process.env.CONDOLA_ENV;
    else process.env.CONDOLA_ENV = saved;
  });
}

/** Exercise the real policy even with an injected transport. */
export function allowTestMail(t: Cleanup, ...recipients: string[]) {
  const { CONDOLA_ENV, MAIL_ALLOWED_RECIPIENTS, MAIL_ALLOWED_UNTIL, MAIL_DAILY_LIMIT } = process.env;
  process.env.CONDOLA_ENV = "test";
  process.env.MAIL_ALLOWED_RECIPIENTS = recipients.join(",");
  process.env.MAIL_ALLOWED_UNTIL = new Date(Date.now() + 3_600_000).toISOString();
  process.env.MAIL_DAILY_LIMIT = "200";
  t.after(() => {
    for (const [key, value] of Object.entries({ CONDOLA_ENV, MAIL_ALLOWED_RECIPIENTS, MAIL_ALLOWED_UNTIL, MAIL_DAILY_LIMIT })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** Register each generated signing fixture before it can reach the capture binding. */
export function newTestMailbox() {
  const email = `${randomUUID()}@example.invalid`;
  process.env.MAIL_ALLOWED_RECIPIENTS = [process.env.MAIL_ALLOWED_RECIPIENTS, email].filter(Boolean).join(",");
  return email;
}
