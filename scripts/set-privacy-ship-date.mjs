// PLT-06 / Gate A(e). Stamp the confirmed production day BEFORE CI and tagging.
// On the immutable release tag, repeat with --check and the actual release day.
// The day is Taipei's: the people who read the text live there. It begins at 08:00 Pacific in winter, 09:00 in summer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { checkPartnerDocuments } from "./partner-consent-check.mjs";

const policy = "content/legal/privacy.md";
const configPath = "config/partner-consent-documents.json";
const versionsPath = "src/server/legal-versions.ts";
const pinsPath = "src/server/legal.test.ts";
const read = path => readFileSync(path, "utf8");
const sha = text => createHash("sha256").update(text).digest("hex");

function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length, 2, `Expected exactly one occurrence of ${from}`);
  return text.replace(from, to);
}

function run(args) {
  const check = args[0] === "--check";
  if (check) args.shift();
  const [date] = args;
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei" }).format(new Date());
  assert.ok(args.length === 1 && date === today && date > "2026-10-29",
    `Supply today's release date in Taipei: [--check] YYYY-MM-DD (${today})`);

  const errors = checkPartnerDocuments();
  assert.equal(errors.length, 0, errors.join("\n"));
  const config = JSON.parse(read(configPath));
  assert.equal(typeof config.privacy_version_provisional, "boolean", "Missing or invalid privacy release marker");
  assert.equal(config.documents.privacy.length, 1);
  const entry = config.documents.privacy[0];
  assert.equal(entry.source, policy);
  assert.equal(entry.version, "v3.0");
  const old = entry.effective_date;
  assert.equal(entry.min_privacy_version, old);
  const text = read(policy);
  if ("sha256" in entry) assert.equal(entry.sha256, sha(text), "Stale privacy sha256 in config");
  assert.match(text, /^- 版本：v3\.0$/m);
  const dated = replaceOnce(
    replaceOnce(text, `- 生效日期：${old}`, `- 生效日期：${date}`),
    `- **修訂日期：** ${old}。`, `- **修訂日期：** ${date}。`,
  );
  const versions = replaceOnce(read(versionsPath),
    `export const PRIVACY_VERSION = "${old}";`, `export const PRIVACY_VERSION = "${date}";`);
  // Never bless unrelated policy edits by regenerating a stale pin.
  const pins = replaceOnce(read(pinsPath), `  privacy: "${sha(text)}",`, `  privacy: "${sha(dated)}",`);
  assert.equal(sha(read("content/legal/archive/privacy-v2.1-2026-10-29.md")),
    "5f7af8226e2defcd4c916bdd9c55d163480e20625fd72831c08d55829274e030", "v2.1 archive changed");
  if (check) {
    assert.equal(config.privacy_version_provisional, false, "Privacy date is still provisional");
    assert.equal(old, date, "Privacy date does not match the production release day");
  } else if (!config.privacy_version_provisional && old !== date) {
    // A released v3.0 keeps its date: it is part of what partners accepted
    // (v3.0@<date>). A new date needs a new version.
    throw new Error(`Privacy v3.0 was already released on ${old}; refusing to re-date it`);
  } else if (old !== date || config.privacy_version_provisional) {
    entry.effective_date = entry.min_privacy_version = date;
    if ("sha256" in entry) entry.sha256 = sha(dated);
    config.privacy_version_provisional = false;
    // Keep production blocked until every other write has succeeded.
    for (const [path, contents] of [
      [policy, dated], [versionsPath, versions], [pinsPath, pins],
      [configPath, JSON.stringify(config, null, 2) + "\n"],
    ]) {
      if (read(path) === contents) continue;
      writeFileSync(path, contents);
      console.log(`Changed: ${path}`);
    }
  }
  console.log(`Privacy v3.0 ${date} sha256 ${sha(dated)}`);
}

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
