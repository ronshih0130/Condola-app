import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { query } from "./db";
import { PARTNER_CODE_ATTEMPT_LIMIT, partnerCodeAttemptKey, previewPartnerCodeLimited } from "./partner-code-limit";
import { inviteAttemptLocked, noteBadInvite } from "./portal-invite";

// OQ-15 / PR-070: real portal_invite_attempts storage, isolated synthetic fixtures.
test("OQ-15 failure lockout, IP/prefix isolation, expiry, and valid preview", async () => {
  const stamp = randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase();
  const code = `OQ${stamp}`;
  const ip = `oq15-${stamp}`, other = `${ip}-other`;
  const key = partnerCodeAttemptKey(ip);
  const keys = [key, partnerCodeAttemptKey(other), ip];
  try {
    await query(`INSERT INTO partner_codes (code, partner_name, standard_price, pro_price, max_uses, active)
      VALUES ($1, 'OQ15 synthetic', 20, 30, 100, true)`, [code]);
    const valid = await previewPartnerCodeLimited(code, ip);
    assert.equal(valid.state, "valid");
    assert.equal((await query(`SELECT 1 FROM portal_invite_attempts WHERE ip=$1`, [key])).rowCount, 0);
    for (let i = 0; i < PARTNER_CODE_ATTEMPT_LIMIT; i++) {
      assert.equal((await previewPartnerCodeLimited("!", ip)).state, "invalid");
    }
    assert.deepEqual(await previewPartnerCodeLimited(code, ip), { state: "invalid", reason: "unknown" });
    assert.deepEqual(await previewPartnerCodeLimited(code, other), valid);
    assert.equal(await inviteAttemptLocked(ip), false);
    await noteBadInvite(ip);
    assert.equal((await query<{ failed_count: number }>(`SELECT failed_count FROM portal_invite_attempts WHERE ip=$1`, [ip])).rows[0].failed_count, 1);
    await query(`UPDATE portal_invite_attempts SET locked_until=now()-interval '1 second' WHERE ip=$1`, [key]);
    assert.deepEqual(await previewPartnerCodeLimited(code, ip), valid);
    assert.equal((await query<{ failed_count: number }>(`SELECT failed_count FROM portal_invite_attempts WHERE ip=$1`, [key])).rows[0].failed_count, PARTNER_CODE_ATTEMPT_LIMIT);
    await previewPartnerCodeLimited("!", ip);
    const reset = (await query<{ failed_count: number; locked_until: Date | null }>(`SELECT failed_count,locked_until FROM portal_invite_attempts WHERE ip=$1`, [key])).rows[0];
    assert.deepEqual(reset, { failed_count: 1, locked_until: null });
  } finally {
    await query(`DELETE FROM portal_invite_attempts WHERE ip=ANY($1::text[])`, [keys]);
    await query(`DELETE FROM partner_codes WHERE code=$1`, [code]);
  }
});
