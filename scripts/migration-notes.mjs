import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const NAME = /^20\d{12}_[a-z0-9_]+$/;

/**
 * Reasons for added migrations: one file per migration, so two PRs never edit the same one.
 * supabase/migration-notes/<migration name without .sql>.json = { "addOnly": false, "reason": "..." }
 * `earlier` is the old shared object, keyed by path. Every reason must belong to a migration that exists.
 */
export function migrationNotes(root, earlier = {}) {
  const dir = path.join(root, "supabase/migration-notes");
  const notes = { ...earlier };
  // Git quotes other characters in paths, and the packing script would then pass over the file.
  for (const file of readdirSync(path.join(root, "supabase/migrations"))) {
    if (/\.sql$/i.test(file) && !NAME.test(file.replace(/\.sql$/, ""))) throw new Error(`supabase/migrations/${file} is not named <14 digits>_<a-z, 0-9, _>.sql`);
  }
  for (const file of existsSync(dir) ? readdirSync(dir).filter((name) => !name.startsWith(".")).sort() : []) {
    const at = `supabase/migration-notes/${file}`;
    const name = path.basename(file, ".json");
    if (!file.endsWith(".json") || !NAME.test(name)) throw new Error(`${at} is not named <migration name>.json`);
    const migration = `supabase/migrations/${name}.sql`;
    if (Object.hasOwn(notes, migration)) throw new Error(`${at} repeats the reason in scripts/write-pr-migrations.mjs; keep only the note`);
    let note;
    try { note = JSON.parse(readFileSync(path.join(dir, file), "utf8")); } catch { throw new Error(`${at} is not valid JSON`); }
    if (note === null || typeof note !== "object" || Object.keys(note).sort().join() !== "addOnly,reason" || typeof note.addOnly !== "boolean" ||
        typeof note.reason !== "string" || !note.reason.trim() || /[\r\n|]/.test(note.reason)) {
      throw new Error(`${at} needs exactly "addOnly" (true or false) and "reason" (one line, no |)`);
    }
    notes[migration] = note;
  }
  for (const migration of Object.keys(notes)) {
    if (!existsSync(path.join(root, migration))) throw new Error(`there is a reason but no migration for ${migration}`);
  }
  return notes;
}

/** Migrations that `commit` has and this tree lacks: removed or renamed, even when the note went with them. */
export function missingSince(root, commit) {
  return execFileSync("git", ["ls-tree", "-r", "-z", "--name-only", commit, "--", "supabase/migrations/"], { cwd: root, encoding: "utf8" })
    .split("\0").filter((file) => file.endsWith(".sql") && !existsSync(path.join(root, file)));
}
