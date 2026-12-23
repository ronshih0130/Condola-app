// Ops only, staging only: prepares the one waiting one-time phrase for the LINE group helper's test
// (app.helper_group_prepare, 20261231235200). A dry run unless --apply is given: every check and the insert run, then
// the transaction is rolled back. The phrase comes only from HELPER_GROUP_PHRASE, never from argv; neither it, its
// hash, the database address nor any LINE id is printed.
//
//   HELPER_GROUP_PHRASE   24 to 64 random hex characters (for example from `openssl rand -hex 16`)
//   HELPER_GROUP_TEST_UNTIL   the same end time as the Worker setting (ISO time with a zone, at most 31 days ahead)
//   CONDOLA_ENV=staging, DATABASE_URL   the staging session connection
//   node scripts/helper-group-prepare.mjs --org <uuid> --lease <uuid> [--apply]
import { createHash } from "node:crypto";
import process from "node:process";
import { pathToFileURL } from "node:url";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The same two steps as src/server/line/helper/hashes.ts (kept equal by helper-group-prepare.test.mjs). */
export function phraseHash(text) {
  const value = String(text ?? "").normalize("NFKC").replace(/[\s-]/g, "").toLowerCase();
  if (!/^[0-9a-f]{24,64}$/.test(value)) throw new Error("HELPER_GROUP_PHRASE must be 24 to 64 hex characters");
  if (new Set(value).size < 8) throw new Error("HELPER_GROUP_PHRASE does not look random");
  return createHash("sha256").update(`condola-helper-phrase-v1:${value}`).digest("hex");
}

export function readInput(argv, env, now = new Date()) {
  const input = { org: "", lease: "", apply: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--org") input.org = argv[++i] ?? "";
    else if (argv[i] === "--lease") input.lease = argv[++i] ?? "";
    else if (argv[i] === "--apply") input.apply = true;
    else throw new Error("unknown argument (the phrase is never an argument)");
  }
  if (env.CONDOLA_ENV !== "staging") throw new Error("CONDOLA_ENV must be staging");
  if (!UUID.test(input.org) || !UUID.test(input.lease)) throw new Error("--org and --lease must be ids");
  const until = ISO.test(env.HELPER_GROUP_TEST_UNTIL ?? "") ? Date.parse(env.HELPER_GROUP_TEST_UNTIL) : NaN;
  if (!(until > now.getTime() && until <= now.getTime() + 31 * 86_400_000)) throw new Error("HELPER_GROUP_TEST_UNTIL must be an ISO time in the next 31 days");
  return { ...input, phraseHash: phraseHash(env.HELPER_GROUP_PHRASE), until: new Date(until) };
}

// The lease's tenants who joined with a LINE account on this company's channel. Exactly one is required.
export const TENANTS_SQL = `SELECT DISTINCT i.id AS identity, i.line_channel_id AS channel
  FROM lease_parties p
  JOIN contacts c ON c.org_id=p.org_id AND c.id=p.contact_id AND c.is_tenant AND c.archived_at IS NULL
  JOIN line_account_links k ON k.org_id=p.org_id AND k.contact_id=c.id AND k.status='linked' AND k.unlinked_at IS NULL
  JOIN app.b033_line_identities i ON i.id=k.login_identity_id AND i.user_id=c.user_id AND i.persona='tenant'
    AND i.status='linked' AND i.unlinked_at IS NULL
 WHERE p.org_id=$1 AND p.lease_id=$2 AND p.role IN ('primary','co_tenant')`;

export async function prepare(client, input) {
  await client.query("BEGIN");
  try {
    const found = (await client.query(TENANTS_SQL, [input.org, input.lease])).rows;
    if (found.length !== 1) throw new Error(`need exactly one tenant of this lease who joined with LINE, found ${found.length}`);
    const id = (await client.query("SELECT app.helper_group_prepare($1,$2,$3,$4,$5,$6) AS id",
      [input.org, input.lease, found[0].channel, found[0].identity, input.phraseHash, input.until])).rows[0].id;
    await client.query(input.apply ? "COMMIT" : "ROLLBACK");
    return id;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

const REASONS = {
  helper_lease: "the company flag is off, its LINE channel is not active, or the lease is not active and signed",
  helper_tenant: "no tenant of this lease joined with that LINE account",
  helper_live: "a LINE group is already linked, and the test covers one group: remove the helper from that group first",
  helper_expiry: "the end time is not in the next 31 days",
};
/** Our own messages and codes only: a driver error may quote values. */
export function safeMessage(error) {
  const message = error instanceof Error ? error.message : "";
  if (REASONS[message]) return REASONS[message];
  return /^(CONDOLA_ENV|HELPER_GROUP_|--org|unknown argument|need exactly one|DATABASE_URL)/.test(message) ? message
    : `database error ${/^[0-9A-Z]{5}$/.test(error?.code ?? "") ? error.code : ""}`.trim();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let client;
  try {
    const input = readInput(process.argv.slice(2), process.env);
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
    const { default: pg } = await import("pg");
    client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const id = await prepare(client, input);
    process.stdout.write(input.apply ? `Prepared ${id}, works until ${input.until.toISOString()}\n`
      : "Dry run passed. Nothing was saved. Add --apply to save.\n");
  } catch (error) {
    process.stderr.write(`Not prepared: ${safeMessage(error)}\n`);
    process.exitCode = 1;
  } finally { await client?.end().catch(() => {}); }
}
