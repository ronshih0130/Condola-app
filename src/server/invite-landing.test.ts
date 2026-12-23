import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { landOnInvite } from "../components/v3/m/leases/invite-landing-rules";

// MGT-54-AC10.
test("邀請租客 lands on the invitation card, and other addresses leave the page alone", () => {
  const seen: string[] = [], card = (id: string) => ({ scrollIntoView: () => { seen.push(id); } });
  const doc = { getElementById: (id: string) => id.startsWith("tenant-invite") ? card(id) : null };
  const one = "tenant-invite-22222222-2222-4222-8222-222222222222";
  assert.equal(landOnInvite(doc, "#tenant-invite"), true); assert.equal(landOnInvite(doc, `#${one}`), true);
  for (const hash of ["", "#lease-signing", "#tenant-invite-x"]) assert.equal(landOnInvite(doc, hash), false);
  assert.equal(landOnInvite({ getElementById: () => null }, "#tenant-invite"), false);
  assert.deepEqual(seen, ["tenant-invite", one]);
  assert.match(readFileSync("src/components/v3/m/leases/mgt180-page.tsx", "utf8"), /id="tenant-invite"[^>]*>\s*<InviteLanding \/>/);
});
