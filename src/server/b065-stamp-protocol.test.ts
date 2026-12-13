import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { Client } from "pg";
import { serialize } from "pg-protocol";
import { accountStampPresentation } from "./b065-account-stamp";
import {
  consentStampByGrant, consentVendorStamp, saveStampByGrant, saveVendorStamp, stampPreviewByGrant,
  stampSha256, vendorStampView, type StampView,
} from "./b065-stamp";
import { b065FontLoader, generateVendorStamp } from "./b065-stamp-generator";

const { prepareValue } = createRequire(import.meta.url)("pg/lib/utils") as { prepareValue: (v: unknown) => unknown };
const fonts = b065FontLoader(
  async () => readFileSync("public/fonts/LXGWWenKaiTC-Regular-Big5-subset.ttf"),
  async () => readFileSync("public/fonts/DroidSansFallback-subset.ttf"),
);
// VEN-18-AC6/AC10. Gate A run C template with synthetic tax and phone digits.
const profile = {
  inputsFit: true, inputsSha256: "a".repeat(64),
  inputs: { name: "Gate A fictional company〔gatea-1211c〕", tax_id: "04595257", representative: null,
    address: "測試地址（非實址）〔gatea-1211c〕", phone_e164: "+12025550100" },
};
const cap = "J510 every stamp protocol message stays under the 64KiB cap";

function mockStampDb(t: TestContext, view?: StampView, fault?: "short" | "digest" | "missing-row") {
  const outbound: Buffer[] = [];
  const inbound: number[] = [];
  const parts: string[] = [];
  const transaction = new Set<Client>();
  let stage = "";
  let checked = false;
  const events: string[] = [];
  t.mock.method(Client.prototype, "connect", async () => undefined);
  t.mock.method(Client.prototype, "end", async () => { outbound.push(serialize.end()); });
  t.mock.method(Client.prototype, "query", async function (this: Client, sql: string, values: unknown[] = []) {
    if (sql === "BEGIN") transaction.clear();
    transaction.add(this);
    assert.equal(transaction.size, 1, "all statements use the transaction client");
    // Mirror pg's unnamed extended query, including its boolean and integer[] mapping.
    if (values.length) {
      outbound.push(serialize.parse({ text: sql }), serialize.bind({ values, valueMapper: prepareValue }),
        serialize.describe({ type: "P" }), serialize.execute(), serialize.sync());
    } else outbound.push(serialize.query(sql));

    function reply(rows: Record<string, unknown>[]) {
      // DataRow has a tag, int32 length, int16 field count and int32 length per field.
      for (const row of rows) {
        let bytes = 7;
        for (const field of Object.values(row)) {
          bytes += 4 + (field == null ? 0 : Buffer.byteLength(typeof field === "object" ? JSON.stringify(field) : String(field)));
        }
        inbound.push(bytes);
      }
      return { rows };
    }
    if (sql.includes("request.jwt.claim.role")) {
      events.push("config");
      return reply([{ role: "service_role", brand: "false" }]);
    }
    if (sql.endsWith("ROLE service_role")) {
      events.push("role");
      return reply([]);
    }
    if (sql.includes("set_config('app.b065_svg_stage'")) {
      if (!values.length) {
        assert.match(sql, /, '', true\)/);
        events.push("clear");
        stage = "";
        checked = false;
        return reply([{ set_config: stage }]);
      }
      assert.match(sql, /\$1, true\)/);
      const part = String(values[0]);
      parts.push(part);
      stage = sql.includes("|| $1") ? stage + part : part;
      events.push("append");
      // Bare set_config echoes the entire accumulated value.
      return reply([/\) IS NOT NULL AS staged/i.test(sql) ? { staged: true } : { set_config: stage }]);
    }
    if (sql.includes("length(current_setting('app.b065_svg_stage'))")) {
      assert.match(sql, /= \$1::int/);
      events.push("check");
      if (fault === "short") stage = stage.slice(0, -1);
      checked = Array.from(stage).length === values[0];
      return reply([{ ok: checked }]);
    }
    if (sql.includes("app.b065_save_stamp") || sql.includes("app.b065_consent_stamp")) {
      const consent = sql.includes("app.b065_consent_stamp");
      events.push(consent ? "consent" : "save");
      const staged = sql.includes("current_setting('app.b065_svg_stage')");
      if (staged) assert.ok(checked);
      if (consent && !staged) {
        assert.match(sql, /\$5,NULL::text,\$6/);
        assert.deepEqual(values.slice(5), [null, null, null, null]);
        return reply([{ r: { status: "consented", version: 1, sha256: values[4], replayed: false } }]);
      }
      const svg = staged ? stage : String(values[4]);
      const sha256 = fault === "digest" ? "0".repeat(64) : stampSha256(svg);
      if (consent) assert.equal(values[4], sha256);
      return reply([{ r: { status: consent ? "consented" : "recorded", version: 1, sha256, replayed: false } }]);
    }
    const grant = sql.includes("app.b065_stamp_preview_by_grant(");
    if (sql.includes("app.b065_stamp_view(") || grant) {
      events.push("view");
      assert.ok(view);
      const result = grant ? { ...profile, status: view.status, latest: view.current } : view;
      const slice = sql.match(/substr\(v\.j, s\.i, (\d+)\) AS chunk/i);
      if (!slice) return reply([{ r: result }]);
      const size = Number(slice[1]);
      assert.ok(size > 0 && size <= 8192);
      assert.match(sql, /SELECT s\.i, octet_length\(v\.j\) AS n, substr\(v\.j, s\.i, \d+\) AS chunk\s+FROM v/i);
      assert.ok(sql.includes(`generate_series(1, length(v.j), ${size})`));
      assert.match(sql, /ORDER BY s\.i/i);
      const json = JSON.stringify(result);
      const chars = Array.from(json);
      const n = Buffer.byteLength(json);
      const rows = [];
      for (let i = 0; i < chars.length; i += size) {
        rows.push({ i: i + 1, n, chunk: chars.slice(i, i + size).join("") });
      }
      if (fault === "missing-row") rows.splice(1, 1);
      return reply(rows);
    }
    assert.match(sql, /^(BEGIN|COMMIT|ROLLBACK)$/);
    events.push(sql);
    return reply([]);
  });
  return { outbound, inbound, parts, events };
}

function storedView(svg: string): StampView {
  return { ...profile, state: "generated", status: "needs_consent", consents: [],
    current: { version: 1, source: "generated", svg, sha256: stampSha256(svg), sealId: null, consented: false, createdAt: "2026-12-11T00:00:00Z" } };
}

test(cap, async t => {
  const art = await generateVendorStamp(profile, fonts);
  const view = storedView(art.svg);
  const { outbound, inbound, parts, events } = mockStampDb(t, view);
  const org = randomUUID(), credential = randomUUID();
  const saved = await saveVendorStamp(credential, org, { ...art, requestId: randomUUID() });
  const loaded = await vendorStampView(credential, org);
  const preview = accountStampPresentation(loaded);
  const largest = Math.max(...outbound.map(message => message.length));
  const row = Math.max(...inbound);
  const bytes = Buffer.byteLength(art.svg);
  assert.ok(largest < 60 * 1024 && row < 60 * 1024, `${cap} (SVG ${bytes}, outbound ${largest}, DataRow ${row})`);
  t.diagnostic(`SVG ${bytes}, largest outgoing message ${largest}, largest DataRow ${row} bytes`);
  assert.ok(bytes >= 130_000);
  assert.deepEqual(saved, { status: "recorded", version: 1, sha256: stampSha256(art.svg), replayed: false });
  assert.deepEqual(loaded, view);
  assert.equal(preview.state, "generated");
  assert.equal(preview.image, "data:image/svg+xml;base64," + Buffer.from(art.svg).toString("base64"));
  assert.equal(parts.join(""), art.svg);
  assert.ok(parts.every(part => part.length <= 8192 && Buffer.byteLength(part) <= 24 * 1024));
  assert.deepEqual(events, ["BEGIN", "config", "role", "clear", ...parts.map(() => "append"), "check", "save", "clear", "COMMIT",
    "BEGIN", "config", "role", "view", "COMMIT"]);
});

test("J510 a short stage rolls back before the stamp gateway", async t => {
  const art = await generateVendorStamp(profile, fonts);
  const { events } = mockStampDb(t, undefined, "short");
  await assert.rejects(saveVendorStamp(randomUUID(), randomUUID(), { ...art, requestId: randomUUID() }));
  assert.deepEqual(events.slice(-2), ["check", "ROLLBACK"]);
  assert.ok(!events.includes("save"));
});

test("J510 a wrong returned digest rolls back the write", async t => {
  const art = await generateVendorStamp(profile, fonts);
  const { events } = mockStampDb(t, undefined, "digest");
  await assert.rejects(saveVendorStamp(randomUUID(), randomUUID(), { ...art, requestId: randomUUID() }));
  assert.deepEqual(events.slice(-3), ["save", "clear", "ROLLBACK"]);
});

test("J510 an incomplete sliced view cannot reach presentation", async t => {
  const art = await generateVendorStamp(profile, fonts);
  const { events } = mockStampDb(t, storedView(art.svg), "missing-row");
  await assert.rejects(vendorStampView(randomUUID(), randomUUID()));
  assert.deepEqual(events.slice(-2), ["view", "ROLLBACK"]);
});

test("J510 grant preview and saves stay bounded, consent stages only supplied art", async t => {
  const art = await generateVendorStamp(profile, fonts);
  const { outbound, inbound, parts, events } = mockStampDb(t, storedView(art.svg));
  const scope = { token: randomUUID(), orgId: randomUUID(), profileId: randomUUID() };
  const previewedSha256 = stampSha256(art.svg);
  await saveStampByGrant(scope, { ...art, requestId: randomUUID() });
  assert.equal((await stampPreviewByGrant(scope)).latest?.svg, art.svg);
  for (const supplied of [art, null]) {
    await consentStampByGrant(scope, { requestId: randomUUID(), previewedSha256, art: supplied });
    await consentVendorStamp(randomUUID(), scope.orgId, { requestId: randomUUID(), previewedSha256, art: supplied });
  }
  assert.equal(events.filter(event => event === "check").length, 3);
  assert.equal(parts.join(""), art.svg.repeat(3));
  assert.ok(outbound.every(message => message.length < 60 * 1024));
  assert.ok(inbound.every(bytes => bytes < 60 * 1024));
});
