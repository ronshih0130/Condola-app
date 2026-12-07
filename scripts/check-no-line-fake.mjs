// Local release proof, read-only: scan actual emitted files, not just source imports.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const bundle = resolve(process.argv[2] ?? ".open-next");
const markers = ["PLT59_LOCAL_ONLY_FAKE_PROVIDER_V1", "line-fake-provider"];
let files = 0, found = false;
function scan(path) {
  const stat = lstatSync(path);
  if (markers.some(marker => relative(bundle, path).includes(marker))) found = true;
  if (stat.isSymbolicLink()) {
    // Do not silently pass an unscanned symlink target.
    throw new Error("Bundle contains an unscanned symlink");
  }
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) scan(join(path, entry));
  } else if (stat.isFile()) {
    files++;
    const content = readFileSync(path);
    if (markers.some(marker => content.includes(Buffer.from(marker)))) found = true;
  }
}
try {
  if (!existsSync(bundle) || !lstatSync(bundle).isDirectory()) throw new Error("Built bundle directory required");
  scan(bundle);
  if (!files) throw new Error("Built bundle is empty");
  if (found) { console.error("FAIL: private LINE fake marker or filename found in bundle"); process.exitCode = 1; }
  else console.log(`PASS: no private LINE fake markers in ${files} bundle files`);
} catch { console.error("FAIL: unable to scan the complete built bundle"); process.exitCode = 1; }
