import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { checkPartnerDocuments } from "./partner-consent-check.mjs";

const store = "src/server/line/owner-group/store.ts";
const policies = list => `export const OWNER_GROUP_POLICIES: readonly string[] = ${list};`;

test("the line of the owners' group, once it is in the code, has the form the stamp expects", () => {
  if (existsSync(store)) assert.equal(readFileSync(store, "utf8").split("export const OWNER_GROUP_POLICIES: readonly string[] = [").length, 2);
});

for (const withGroup of [false, true]) test(`PLT-06 release stamping moves exactly the v3 dates and pin, with read-only tag verification, ${withGroup ? "with" : "without"} the owners' group`, t => {
  const cwd = mkdtempSync(join(tmpdir(), "privacy-ship-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = resolve("scripts/set-privacy-ship-date.mjs");
  const config = "config/partner-consent-documents.json";
  const archive = "content/legal/archive/privacy-v2.1-2026-10-29.md";
  const policy = "content/legal/privacy.md";
  const versions = "src/server/legal-versions.ts";
  const pins = "src/server/legal.test.ts";
  const read = path => readFileSync(join(cwd, path), "utf8");
  const files = [config, archive, policy, versions, pins];
  const before = `// one\n${policies("[]")}\n// two\n`;
  for (const file of files) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    copyFileSync(file, join(cwd, file));
  }
  // After the release the real files say "released". The copy starts before it, so that this test also passes on the commit with the date.
  writeFileSync(join(cwd, config), JSON.stringify({ ...JSON.parse(read(config)), privacy_version_provisional: true }, null, 2) + "\n");
  if (withGroup) { files.push(store); mkdirSync(dirname(join(cwd, store)), { recursive: true }); writeFileSync(join(cwd, store), before); }
  const original = files.map(read);
  const previous = JSON.parse(read(config)).documents.privacy[0].effective_date;
  const date = previous === "2028-02-29" ? "2028-03-01" : "2028-02-29";
  // Midnight in Taipei. Freeze only the child clock, never the release script.
  const midnight = Date.parse(`${date}T00:00:00+08:00`), nextMidnight = midnight + 86_400_000;
  const at = now => (...args) => {
    const clock = `import { mock } from "node:test"; mock.timers.enable({apis:["Date"],now:${now}});`;
    return spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(clock)}`, script, ...args],
      { cwd, encoding: "utf8" });
  };
  const run = at(midnight);
  for (const invalid of ["2026-10-29", "2027-02-29", "2027-1-01", "2028-02-28", "2028-03-02", "2099-12-31"]) {
    assert.equal(run(invalid).status, 1);
  }
  assert.equal(at(midnight - 1)(date).status, 1);
  assert.equal(run("--check", date).status, 1);
  assert.deepEqual(files.map(read), original);
  const result = run(date);
  assert.equal(result.status, 0, result.stderr);
  for (const file of [policy, versions, config, pins]) assert.ok(result.stdout.includes(file));
  assert.deepEqual(checkPartnerDocuments(cwd), []);
  const expected = JSON.parse(original[0]);
  const hash = createHash("sha256").update(read(policy)).digest("hex");
  expected.privacy_version_provisional = false;
  expected.documents.privacy[0].effective_date = date;
  expected.documents.privacy[0].min_privacy_version = date;
  if ("sha256" in expected.documents.privacy[0]) expected.documents.privacy[0].sha256 = hash;
  assert.deepEqual(JSON.parse(read(config)), expected);
  assert.equal(read(archive), original[1]);
  assert.equal(read(policy), original[2].replace(`生效日期：${previous}`, `生效日期：${date}`)
    .replace(`修訂日期：** ${previous}`, `修訂日期：** ${date}`));
  assert.ok(read(versions).includes(`export const PRIVACY_VERSION = "${date}";`));
  assert.ok(read(pins).includes(`privacy: "${hash}"`));
  if (withGroup) assert.equal(read(store), before.replace("[];", `["${date}"];`));
  else assert.ok(!existsSync(join(cwd, store)) && result.stdout.includes("No owners' group"));
  const stamped = files.map(read);
  assert.equal(run("--check", date).status, 0);
  // The whole day in Taipei, to its last millisecond.
  assert.equal(at(nextMidnight - 1)("--check", date).status, 0);
  const late = at(nextMidnight)("--check", date);
  assert.equal(late.status, 1);
  assert.match(late.stderr, /Supply today's release date in Taipei/);
  const repeat = run(date);
  assert.equal(repeat.status, 0);
  assert.doesNotMatch(repeat.stdout, /Changed:/);
  assert.deepEqual(files.map(read), stamped);
  if (withGroup) {
    // The date of another policy, or the line in another form: refused, nothing written. Only the line missing its date: a second stamp adds it.
    for (const wrong of ['["2026-10-29"]', '[PRIVACY_VERSION]', `["${date}", "2026-10-29"]`]) {
      writeFileSync(join(cwd, store), before.replace("[];", `${wrong};`));
      const state = files.map(read);
      assert.equal(run(date).status, 1); assert.equal(run("--check", date).status, 1);
      assert.deepEqual(files.map(read), state);
    }
    writeFileSync(join(cwd, store), before);
    const silent = run("--check", date);
    assert.equal(silent.status, 1); assert.match(silent.stderr, /owners' group does not name this privacy date/);
    assert.equal(run(date).status, 0);
    assert.deepEqual(files.map(read), stamped);
  }
  const pending = { ...expected, privacy_version_provisional: true };
  writeFileSync(join(cwd, config), JSON.stringify(pending));
  assert.equal(run("--check", date).status, 1);
  assert.deepEqual(JSON.parse(read(config)), pending);
  assert.equal(run(date).status, 0);
  assert.deepEqual(JSON.parse(read(config)), expected);

  const next = at(Date.parse("2028-03-02T12:00:00Z"));
  assert.equal(next("--check", "2028-03-02").status, 1);
  writeFileSync(join(cwd, policy), read(policy) + "unapproved edit\n");
  const changed = files.map(read);
  assert.equal(next("2028-03-02").status, 1);
  assert.deepEqual(files.map(read), changed);
  writeFileSync(join(cwd, policy), stamped[2]);

  // An optional privacy pin must follow the policy, never bless a stale input pin.
  expected.documents.privacy[0].sha256 = "0".repeat(64);
  writeFileSync(join(cwd, config), JSON.stringify(expected));
  assert.equal(next("2028-03-02").status, 1);
  expected.documents.privacy[0].sha256 = hash;
  writeFileSync(join(cwd, config), JSON.stringify(expected));
  // A released v3.0 is never re-dated: that would change the partner evidence key v3.0@<date>.
  const released = files.map(read);
  const redate = next("2028-03-02");
  assert.equal(redate.status, 1);
  assert.match(redate.stderr, /already released on/);
  assert.deepEqual(files.map(read), released);
});
