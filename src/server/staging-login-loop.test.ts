import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { sessionCookie, SESSION_COOKIE } from "./auth";
import { expiredAuthCookies } from "./sign-out";
import { cookieFrom } from "./vendor-workbench";

// PLT-02: production's cookie is on .condola.app, so a browser also sends it to staging.condola.app.
// Reading it instead of staging's own sent people back to /login after every sign-in.
test("PLT-02 staging reads its own session whichever side production's cookie is on", t => {
  const before = process.env.CONDOLA_ENV;
  t.after(() => { if (before === undefined) delete process.env.CONDOLA_ENV; else process.env.CONDOLA_ENV = before; });
  process.env.CONDOLA_ENV = "staging";
  const { name } = sessionCookie("own", false);
  for (const cookie of [`${name}=own; condola_session=production`, `condola_session=production; ${name}=own`]) {
    const request = new NextRequest("https://staging.condola.app/m", { headers: { cookie } });
    assert.equal(cookieFrom(request, SESSION_COOKIE), "own", "staging read production's session");
  }
  assert.equal(expiredAuthCookies().some(line => /Domain=\.condola\.app/.test(line)), false, "staging sign-out clears production's session");
});
