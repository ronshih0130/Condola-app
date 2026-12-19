// PLT-55 AC10/12: disposable DB coverage for the channel RPC and B-101 link consent.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { PRIVACY_VERSION, TERMS_VERSION } from "./legal-versions";
import { asApiRole } from "./esign/line-source-guard.test";
import { notificationSwitchCopy, VENDOR_LINE_CONSENT_TEXT_KEY } from "../i18n/lanes/brand-v3-notification-switch";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
test("PLT-55 self channels: identity isolation, masks and idempotent B-101 consent", async () => {
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  await db.connect();
  try {
    const hash = () => createHash("sha256").update(randomUUID()).digest("hex");
    async function session(user: string) {
      const token = hash();
      await db.query("INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [user, token]);
      return token;
    }
    async function channels(token: string, persona: string, agree = false, org = ORG_ID) {
      await db.query("BEGIN");
      try {
        await asApiRole(db, "service_role");
        const result = (await db.query("SELECT app.b120_self_channels($1,$2,$3,$4) AS channels",
          [token, org, persona, agree])).rows[0].channels;
        await db.query("COMMIT");
        return result;
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      }
    }
    for (const key of ["line_platform", "vendor_account"]) {
      await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
    }
    await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"line_platform\":true,\"vendor_account\":true,\"vendor_dispatch\":true}'::jsonb WHERE id=$1", [ORG_ID]);
    const channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
    await db.query("UPDATE organizations SET line_channel_id=$2 WHERE id=$1", [ORG_ID, channel]);

    async function contact(persona: "tenant" | "owner" | "vendor", phone: string, link = true, org = ORG_ID) {
      const user = randomUUID();
      const email = `${user}@example.invalid`;
      await db.query("INSERT INTO auth.users(id,email,email_confirmed_at,role,aud) VALUES($1,$2,now(),'authenticated','authenticated')", [user, email]);
      await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),'2026-10-22','2026-10-22','portal')", [user]);
      const token = await session(user);
      const id = (await db.query("INSERT INTO contacts(org_id,user_id,display_name,email,phone_e164,is_tenant,is_owner,is_vendor) VALUES($1,$2,'Synthetic contact',$3,$4,$5,$6,$7) RETURNING id",
        [org, persona === "vendor" ? null : user, email, phone, persona === "tenant", persona === "owner", persona === "vendor"])).rows[0].id;
      if (!link) return { token, user, email, id, linkId: null };
      const identity = (await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state) VALUES($1,$2,$3,$4,true) RETURNING id",
        [channel, hash(), user, persona])).rows[0].id;
      if (persona === "vendor") {
        // B-101 provenance: LINE-created account, no B-026 invite.
        await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,line_identity_id) VALUES($1,$2,$3,$4)", [org, id, user, identity]);
      }
      const linkId = (await db.query("INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,login_identity_id,persona,identity_verified_at,linked_at,notification_opt_in,is_friend) VALUES($1,$2,$3,'linked',$4,$5,now(),now(),false,true) RETURNING id",
        [org, id, channel, identity, persona])).rows[0].id;
      return { token, user, email, id, linkId };
    }
    const tenant = await contact("tenant", "+886912345678");
    const owner = await contact("owner", "+12025550123");
    const vendor = await contact("vendor", "+886987654321");
    const other = await contact("tenant", "+12025550987", false);
    const foreign = await contact("tenant", "+12025550555", false, ORG2_ID);
    const snapshot = async (id: string | null) => (await db.query("SELECT to_jsonb(l) AS link FROM line_account_links l WHERE id=$1", [id])).rows[0].link;

    await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),$2,$3,'portal')", [USERS.admin, TERMS_VERSION, PRIVACY_VERSION]);
    const staffConsent = (await db.query("SELECT terms_version,privacy_version FROM consents WHERE user_id=$1 ORDER BY recorded_at DESC,id DESC LIMIT 1", [USERS.admin])).rows[0];
    assert.deepEqual(staffConsent, { terms_version: TERMS_VERSION, privacy_version: PRIVACY_VERSION });
    assert.equal((await db.query("SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id=$1 AND user_id=$2 AND status='active') AS active", [ORG_ID, USERS.admin])).rows[0].active, true);
    // The current consent and live session leave active staff membership as the
    // reason for denial at the shared identity admission guard (before contact lookup).
    await assert.rejects(channels(await session(USERS.admin), "tenant"), {
      code: "42501", message: "errors.forbidden",
      where: /PL\/pgSQL function app\.b120_self_channel_identity\(text,uuid,text,boolean\) line 24 at RAISE/,
    });
    await assert.rejects(channels(tenant.token, "owner"), { code: "42501" });
    await assert.rejects(channels(foreign.token, "tenant"), { code: "42501" });
    await assert.rejects(channels(owner.token, "vendor", true), { code: "42501" });
    const revoked = await session(tenant.user);
    await db.query("UPDATE auth_sessions SET revoked_at=now() WHERE token_hash=$1", [revoked]);
    await assert.rejects(channels(revoked, "tenant"), { code: "42501" });

    for (const [persona, account, phone] of [["tenant", tenant, "0912-***-678"], ["owner", owner, "***-***-123"]] as const) {
      const before = await snapshot(account.linkId);
      const read = await channels(account.token, persona);
      assert.equal(read.phone, phone);
      assert.equal(read.email, account.email);
      assert.equal(read.line, "linked");
      await assert.rejects(channels(account.token, persona, true), { code: "42501" });
      assert.deepEqual(await snapshot(account.linkId), before);
    }
    const unlinked = await channels(other.token, "tenant");
    assert.equal(unlinked.email, other.email);
    assert.equal(unlinked.phone, "***-***-987");
    assert.equal(unlinked.line, "unlinked");
    assert.equal((await channels(vendor.token, "vendor")).line, "notAgreed");
    const before = await snapshot(vendor.linkId);
    assert.equal(before.notification_opt_in, false);
    assert.equal(before.consented_at, null);
    assert.equal(before.consent_text_key, null);
    const agreed = await channels(vendor.token, "vendor", true);
    assert.equal(agreed.line, "linked");
    assert.equal(agreed.email, vendor.email);
    assert.equal(agreed.phone, "0987-***-321");
    const after = await snapshot(vendor.linkId);
    // This update succeeds through b033_link_verified_guard's vendor-account branch.
    assert.equal(after.notification_opt_in, true);
    assert.ok(after.consented_at);
    assert.equal(after.consent_text_key, VENDOR_LINE_CONSENT_TEXT_KEY);
    assert.equal(after.consent_text_key, "line.notification.vendor.v1");
    assert.equal(notificationSwitchCopy("zh-TW").consentBody, "我同意透過 LINE 接收{company}的服務通知。");
    assert.deepEqual(await channels(vendor.token, "vendor", true), agreed);
    assert.deepEqual(await snapshot(vendor.linkId), after);
    assert.equal((await channels(other.token, "tenant")).line, "unlinked");
  } finally {
    await db.end();
    await clone.cleanup();
  }
});
