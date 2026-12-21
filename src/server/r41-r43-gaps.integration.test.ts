/** Audit 2026-12-14 R41/R43 gaps (P-4, P-6) on a disposable seeded DB. setup() rejects non-disposable URLs.
 * - readPropertyLeaseRents picks the same lease, and so the same rent, as the MGT-172 room rows.
 * - It is org-scoped and money-gated on the LIVE custom-role authority (B-017), including a revoked snapshot.
 * - The property reader's current owner matches the /m/properties list for current, archived and expired owners.
 * - #557 M2: only the current primary ownership can be shown or changed by the phone visibility form.
 * No role SQL: custom roles go through the real governance path, as in b074-record-money. */
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { setup, staff } from "./b005-s2b-test-fixture";
import { query, tx, withClient } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { insertTestAuthSession } from "./test-auth-session";
import { buildStoredConsent } from "./consent";
import { brandProperty } from "./b3-property";
import { propertyDetail } from "./queries";
import { setOwnerPhoneVisibility } from "./domain";
import { FlowError } from "./errors";
import { PROPERTY_LEASE_RENTS_SQL, readMgt172RoomRows, readPropertyLeaseRents } from "./mgt172-room-rows";
import { readMgt175List } from "./mgt175-lists";
import { governCustomRole, resolveCustomRoleSession } from "./b017-custom-role-governance";
import type { Session } from "./types";
import type { Mgt172Room } from "../components/v3/m/properties/room-rows";
import type { ListRow } from "./mgt175-lists";

async function property(orgId: string) {
  const id = randomUUID();
  await query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone,address)
    VALUES($1,$2,$3,'TW','TWD','Asia/Taipei','{"city":"Synthetic city","street":"Synthetic street"}')`, [id, orgId, `R41 ${id.slice(0, 8)}`]);
  return id;
}
async function room(orgId: string, propertyId: string) {
  const unit = randomUUID(), id = randomUUID();
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode,floor) VALUES($1,$2,$3,$4,'by_room','3')", [unit, orgId, propertyId, `U-${unit.slice(0, 8)}`]);
  await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')", [id, orgId, unit]);
  return { id, unit };
}
async function lease(orgId: string, propertyId: string, space: { id: string; unit: string }, status: string, start: string, end: string, rent: number) {
  return (await query<{ id: string }>(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5::lease_status,'imported',$6,$7,'TWD',$8) RETURNING id::text`, [orgId, propertyId, space.unit, space.id, status, start, end, rent])).rows[0].id;
}
async function member(role: "manager"): Promise<{ session: Session; memberId: string }> {
  const userId = randomUUID();
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${randomUUID()}@example.invalid`]);
  const memberId = (await query<{ id: string }>("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active') RETURNING id::text", [ORG_ID, userId, role])).rows[0].id;
  const sessionId = await withClient(c => insertTestAuthSession(c, userId));
  return { session: { ...staff, userId, sessionId, role, consent: buildStoredConsent("reconsent") }, memberId };
}
async function ready(s: Session, id: string) {
  const result = await brandProperty(s, id);
  if (result.state !== "ready") assert.fail("property reader unavailable");
  return result;
}

test("R41/R43 P-6 lease-rent parity and money gate; P-4 current owner on page and list", async t => {
  const cleanup = await setup();
  const savedAllow = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  try {
    staff.consent = buildStoredConsent("reconsent");
    for (const key of ["daily_ops_panel", "room_invite_v1"]) {
      await query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] }]);
      await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=ANY($1::uuid[])", [[ORG_ID, ORG2_ID], key]);
    }
    await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID]]);

    const p = await property(ORG_ID);
    const active = await room(ORG_ID, p), renewal = await room(ORG_ID, p), drafts = await room(ORG_ID, p), ended = await room(ORG_ID, p);
    await lease(ORG_ID, p, active, "active", "2026-01-01", "2026-12-31", 1000000);
    await lease(ORG_ID, p, renewal, "active", "2026-01-01", "2026-12-31", 1100000);
    await lease(ORG_ID, p, renewal, "pending_signature", "2027-01-01", "2027-12-31", 1200000);
    await lease(ORG_ID, p, drafts, "draft", "2027-01-01", "2027-12-31", 1300000);
    await lease(ORG_ID, p, drafts, "draft", "2028-01-01", "2028-12-31", 1400000);
    await lease(ORG_ID, p, ended, "ended", "2024-01-01", "2024-12-31", 1500000);

    await t.test("P-6: one rent per room, the same lease as the MGT-172 room rows", async () => {
      const rents = await readPropertyLeaseRents(staff, p);
      const data = await ready(staff, p);
      const detail = await propertyDetail(staff, p, true);
      assert.ok(detail);
      const rows = await readMgt172RoomRows(staff, data, detail!, true);
      assert.ok(rows?.money, "room rows read money");
      const units = await readMgt175List(staff, "units");
      if (units.state !== "ready") assert.fail("units list unavailable");
      for (const space of [active, renewal, drafts]) {
        const row: Mgt172Room = rows!.rows.find(r => r.id === space.id)!;
        assert.ok(row.leaseId, "R41_LEASE_RENT_PARITY selected lease");
        const selected: string = (await query<{ rent: string }>("SELECT rent_amount_minor::text AS rent FROM leases WHERE id=$1", [row.leaseId])).rows[0].rent;
        assert.equal(rents[space.id]?.amount, selected, "R41_LEASE_RENT_PARITY rent of the room rows' selected lease");
        assert.equal(units.rows.find(r => r.id === space.id)?.room?.rent?.amount, selected, "R41_LEASE_RENT_PARITY 單位與房間 rent");
        // The MGT-172 rows read a draft's amount through leaseDetail; active and renewal rooms come from the rent roll.
        if (space !== drafts) assert.equal(row.rent?.amount, selected, "R41_LEASE_RENT_PARITY room-row rent");
      }
      assert.equal(rents[renewal.id]?.amount, "1100000", "R41_LEASE_RENT_PARITY the active lease wins over its renewal");
      assert.equal(rents[ended.id], undefined, "R41_LEASE_RENT_PARITY an ended lease gives no rent");
      assert.deepEqual(Object.keys(rents).sort(), [active.id, renewal.id, drafts.id].sort());
    });

    await t.test("P-6: a cross-org session reads nothing", async () => {
      const other: Session = { ...staff, orgId: ORG2_ID, liveOrgId: ORG2_ID, userId: USERS.coastAdmin, sessionId: await withClient(c => insertTestAuthSession(c, USERS.coastAdmin)) };
      assert.deepEqual(await readPropertyLeaseRents(other, p), {}, "R41_LEASE_RENT_ORG_SCOPE");
    });

    await t.test("P-6: props.view without stmt.view, and a snapshot whose stmt.view was revoked, read no rents", async () => {
      process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
      await query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
      await query(`UPDATE organizations SET feature_flags=feature_flags || '{"custom_roles":true}'::jsonb WHERE id=$1`, [ORG_ID]);
      try {
        const viewer = await member("manager");
        assert.ok(Object.keys(await readPropertyLeaseRents(viewer.session, p)).length > 0, "a native manager reads rents");
        const noMoney = await governCustomRole(staff, { operation: "create", grants: ["props.view"], requestId: randomUUID() } as never) as { roleId: string };
        await governCustomRole(staff, { operation: "assign", roleId: noMoney.roleId, memberId: viewer.memberId, requestId: randomUUID() } as never);
        assert.deepEqual(await readPropertyLeaseRents(viewer.session, p), {}, "R41_LEASE_RENT_MONEY_GATE saved native session");
        assert.deepEqual(await readPropertyLeaseRents(await resolveCustomRoleSession(viewer.session), p), {}, "R41_LEASE_RENT_MONEY_GATE resolved session");

        const revoked = await member("manager");
        const money = await governCustomRole(staff, { operation: "create", grants: ["props.view", "stmt.view"], requestId: randomUUID() } as never) as { roleId: string };
        await governCustomRole(staff, { operation: "assign", roleId: money.roleId, memberId: revoked.memberId, requestId: randomUUID() } as never);
        const snapshot = await resolveCustomRoleSession(revoked.session);
        assert.ok(snapshot.customRole?.keys?.includes("stmt.view"));
        assert.ok(Object.keys(await readPropertyLeaseRents(snapshot, p)).length > 0, "granted: rents");
        await governCustomRole(staff, { operation: "revise", roleId: money.roleId, grants: ["props.view"], requestId: randomUUID() } as never);
        assert.ok(snapshot.customRole?.keys?.includes("stmt.view"), "the session still carries the old snapshot");
        assert.deepEqual(await readPropertyLeaseRents(snapshot, p), {}, "R41_LEASE_RENT_MONEY_GATE revoked mid-session");

        // #557 review H1: authority and rents come from one snapshot. Between the reader's in-transaction authority check
        // and its rent query, another connection revokes stmt.view and raises the rent. The reader returns the amount its
        // checked authority covered, never the newer one; the next read sees the revocation.
        const raced = await member("manager");
        const racedRole = await governCustomRole(staff, { operation: "create", grants: ["props.view", "stmt.view"], requestId: randomUUID() } as never) as { roleId: string };
        await governCustomRole(staff, { operation: "assign", roleId: racedRole.roleId, memberId: raced.memberId, requestId: randomUUID() } as never);
        const racedSession = await resolveCustomRoleSession(raced.session);
        assert.equal((await readPropertyLeaseRents(racedSession, p))[active.id]?.amount, "1000000", "granted before the race");
        let options: unknown, fired = false;
        const racing: typeof tx = (userId, fn, scope, opts) => {
          options = opts;
          return tx(userId, async (client) => {
            const run = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
            (client as unknown as { query: unknown }).query = async (...a: unknown[]) => {
              if (a[0] === PROPERTY_LEASE_RENTS_SQL && !fired) {
                fired = true;
                await governCustomRole(staff, { operation: "revise", roleId: racedRole.roleId, grants: ["props.view"], requestId: randomUUID() } as never);
                await query("UPDATE leases SET rent_amount_minor=rent_amount_minor+1 WHERE org_id=$1 AND target_room_id=$2 AND status='active'", [ORG_ID, active.id]);
              }
              return run(...a);
            };
            return fn(client);
          }, scope, opts);
        };
        try {
          const racedRents = await readPropertyLeaseRents(racedSession, p, { transaction: racing });
          assert.ok(fired, "the race ran between the authority check and the rent query");
          assert.deepEqual(options, { isolation: "repeatable read", readOnly: true }, "R41_LEASE_RENT_ONE_SNAPSHOT isolation");
          assert.equal(racedRents[active.id]?.amount, "1000000", "R41_LEASE_RENT_ONE_SNAPSHOT never the newer amount");
          assert.deepEqual(await readPropertyLeaseRents(racedSession, p), {}, "R41_LEASE_RENT_ONE_SNAPSHOT the next read sees the revocation");
        } finally {
          await query("UPDATE leases SET rent_amount_minor=1000000 WHERE org_id=$1 AND target_room_id=$2 AND status='active'", [ORG_ID, active.id]);
        }
      } finally {
        await query(`UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','false') WHERE key='custom_roles'`);
        await query(`UPDATE organizations SET feature_flags=feature_flags - 'custom_roles' WHERE id=$1`, [ORG_ID]);
        if (savedAllow === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = savedAllow;
      }
    });

    await t.test("R41_OWNER_PHONE_CURRENT_ROW", async () => {
      const id = await property(ORG_ID);
      await room(ORG_ID, id);
      async function ownership(name: string, from: number, to: number | null, primary = true) {
        const contact = (await query<{ id: string }>(
          "INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,$2,true) RETURNING id::text",
          [ORG_ID, name],
        )).rows[0].id;
        const row = (await query<{ id: string }>(`INSERT INTO property_owners
          (org_id,property_id,owner_contact_id,effective_from,effective_to,is_primary,can_view_tenant_phone)
          VALUES($1,$2,$3,current_date+$4::int,current_date+$5::int,$6,false) RETURNING id::text`,
          [ORG_ID, id, contact, from, to, primary])).rows[0];
        return { ...row, contact, name };
      }
      async function visible(rowId: string) {
        return (await query<{ visible: boolean }>(
          "SELECT can_view_tenant_phone AS visible FROM property_owners WHERE id=$1", [rowId],
        )).rows[0].visible;
      }
      const archived = await ownership("Archived", -2, null);
      await query("UPDATE contacts SET archived_at=now() WHERE id=$1", [archived.contact]);
      const stale = [archived, await ownership("Expired", -2, -1), await ownership("Ends today", -1, 0),
        await ownership("Future", 1, null)];
      for (const v3 of [false, true]) assert.equal((await propertyDetail(staff, id, v3))?.owner, null);

      const secondary = await ownership("Secondary", -1, null, false);
      const current = await ownership("Current", 0, null);
      for (const v3 of [false, true]) assert.equal((await propertyDetail(staff, id, v3))?.owner?.id, current.id);
      assert.equal(await visible(current.id), false);
      await setOwnerPhoneVisibility(staff, current.id, true);
      assert.equal(await visible(current.id), true);

      for (const row of [...stale, secondary]) {
        await assert.rejects(setOwnerPhoneVisibility(staff, row.id, true),
          error => error instanceof FlowError && error.key === "errors.notFound", row.name);
        assert.equal(await visible(row.id), false, row.name);
      }
      const other: Session = { ...staff, orgId: ORG2_ID, liveOrgId: ORG2_ID, userId: USERS.coastAdmin,
        sessionId: await withClient(c => insertTestAuthSession(c, USERS.coastAdmin)) };
      await assert.rejects(setOwnerPhoneVisibility(other, current.id, false),
        error => error instanceof FlowError && error.key === "errors.notFound");
      assert.equal(await visible(current.id), true);
    });

    await t.test("P-4: the page's current owner matches the /m/properties list (current, archived, expired)", async () => {
      const cases = [] as { state: string; id: string; current: boolean }[];
      for (const [state, archived, to, current] of [["current", false, null, true], ["archived", true, null, false], ["expired", false, "2025-01-01", false]] as const) {
        const id = await property(ORG_ID);
        await room(ORG_ID, id);
        const contact = (await query<{ id: string }>("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,$2,true) RETURNING id::text", [ORG_ID, `Owner ${state}`])).rows[0].id;
        await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,'2024-01-01',$4)", [ORG_ID, id, contact, to]);
        if (archived) await query("UPDATE contacts SET archived_at=now() WHERE id=$1", [contact]);
        cases.push({ state, id, current });
      }
      const list = await readMgt175List(staff, "properties");
      if (list.state !== "ready") assert.fail("list unavailable");
      for (const c of cases) {
        const data = await ready(staff, c.id);
        const row: ListRow = list.rows.find(r => r.id === c.id)!;
        assert.equal(data.ownerName ?? null, row.owner ?? null, `R41_OWNER_LIST_PAGE_MISMATCH ${c.state}`);
        assert.equal(!!data.ownerContactId, c.current, `R41_OWNER_CURRENT ${c.state}`);
        assert.equal(data.rows.every(r => r.pending.includes("owner")), !c.current, `R41_OWNER_ROW_FACT ${c.state}`);
      }
    });
  } finally {
    await cleanup();
  }
});
