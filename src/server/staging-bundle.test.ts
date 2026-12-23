import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("the staging tarball contains the scheduled worker entry and the OpenNext worker it imports", () => {
  const root = mkdtempSync(path.join(tmpdir(), "condola-bundle-"));
  try {
    mkdirSync(path.join(root, ".open-next"));
    mkdirSync(path.join(root, "public/fonts"), { recursive: true });
    mkdirSync(path.join(root, "src/server/fonts"), { recursive: true });
    writeFileSync(path.join(root, "custom-worker.mjs"), readFileSync("custom-worker.mjs"));
    copyFileSync("cold-start.mjs", path.join(root, "cold-start.mjs"));
    copyFileSync("stale-form.mjs", path.join(root, "stale-form.mjs"));
    copyFileSync(
      "public/fonts/DroidSansFallback-subset.ttf",
      path.join(root, "public/fonts/DroidSansFallback-subset.ttf"),
    );
    copyFileSync("src/server/fonts/DejaVuSans.ttf", path.join(root, "src/server/fonts/DejaVuSans.ttf"));
    writeFileSync(
      path.join(root, ".open-next/worker.js"),
      "export default { fetch() { return new Response('ok'); } };\n",
    );
    writeFileSync(path.join(root, "wrangler.jsonc"), readFileSync("wrangler.jsonc"));
    writeFileSync(path.join(root, "package.json"), readFileSync("package.json"));
    writeFileSync(path.join(root, "COMMIT"), "abc\nsubject\n");
    const out = path.join(root, "bundle.tar.gz");
    execFileSync("bash", ["scripts/pack-staging-bundle.sh", out], {
      env: { ...process.env, SOURCE_ROOT: root },
      encoding: "utf8",
    });
    const names = execFileSync("tar", ["-tzf", out], { encoding: "utf8" });
    assert.match(names, /^\.\/custom-worker\.mjs$/m);
    assert.match(names, /^\.\/cold-start\.mjs$/m);
    assert.match(names, /^\.\/stale-form\.mjs$/m);
    assert.doesNotMatch(names, /^\.\/id-purge-cron\.mjs$/m);
    assert.match(names, /^\.\/\.open-next\/worker\.js$/m);
    assert.match(names, /^\.\/public\/fonts\/DroidSansFallback-subset\.ttf$/m);
    assert.match(names, /^\.\/src\/server\/fonts\/DejaVuSans\.ttf$/m);
    assert.match(names, /^\.\/pr-migrations\/MANIFEST\.md$/m);
    assert.match(names, /^\.\/pr-migrations\/PERMISSIONS\.md$/m);
    const entry = execFileSync("tar", ["-xOf", out, "./custom-worker.mjs"], { encoding: "utf8" });
    assert.ok(Buffer.byteLength(entry) < 4096);
    assert.match(entry, /scheduled\(/);
    assert.match(entry, /\/api\/cron\/purge-id-documents/);
    assert.doesNotMatch(entry, /purge_due_identity_documents/);
    assert.doesNotMatch(entry, /from "pg"/);
    assert.doesNotMatch(entry, /require\("events"\)/);
    assert.doesNotMatch(entry, /id-purge-cron/);
    assert.match(entry, /\/api\/cron\/reminders/);
    assert.match(entry, /id-purge failed/);
    assert.match(entry, /import \{ default as handler \} from "\.\/\.open-next\/worker\.js"/);
    assert.match(entry, /globalThis\.__CONDOLA_FONTS/);
    assert.doesNotMatch(entry, /export const DOQueueHandler/);
    const manifest = execFileSync("tar", ["-xOf", out, "./pr-migrations/MANIFEST.md"], { encoding: "utf8" });
    assert.match(manifest, /add-only/);
    const permissions = execFileSync("tar", ["-xOf", out, "./pr-migrations/PERMISSIONS.md"], { encoding: "utf8" });
    assert.match(permissions, /dedupe_live_identity_documents/);
    assert.match(permissions, /id_number_stored_mask/);
    const built = execFileSync("tar", ["-xOf", out, "./.open-next/worker.js"], { encoding: "utf8" });
    assert.match(built, /export default/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B137 runtime encryption key is registered without bundling its value", () => {
  const worker = readFileSync("wrangler.jsonc", "utf8");
  assert.equal((worker.match(/Optional runtime secret LINE_RECIPIENT_ENCRYPTION_KEY/g) ?? []).length, 2);
  for (const file of ["scripts/make-staging-bundle.sh", "scripts/secrets-run.sh"]) {
    assert.match(readFileSync(file, "utf8"), /deny = \{[^}]*"LINE_RECIPIENT_ENCRYPTION_KEY"/);
  }
  assert.match(readFileSync("scripts/cf-deploy-staging.sh", "utf8"), /unset DATABASE_URL[\s\S]*?LINE_RECIPIENT_ENCRYPTION_KEY/);
  assert.match(readFileSync(".env.example", "utf8"), /^# LINE_RECIPIENT_ENCRYPTION_KEY /m);
});

test("no env uploads source maps: Cloudflare refuses a version whose maps are larger than 60 MiB", () => {
  const worker = readFileSync("wrangler.jsonc", "utf8");
  assert.deepEqual(worker.match(/"upload_source_maps"\s*:\s*\w+/g), ['"upload_source_maps": false'], "set once, for every env");
  assert.ok(worker.indexOf('"upload_source_maps"') < worker.indexOf('"env": {'), "at the top level, which every env inherits");
});
