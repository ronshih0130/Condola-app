import { svc } from "../../db";
import { logServerError } from "../../errors";

/** Expired group links and replay keys of the staging test. Only staging has such rows. Never throws. */
export async function purgeHelper(env: Record<string, string | undefined> = process.env,
  run: () => Promise<unknown> = () => svc(null, c => c.query("SELECT app.helper_purge()"))): Promise<void> {
  if (env.CONDOLA_ENV !== "staging") return;
  try { await run(); } catch (error) { logServerError("helper_purge", error); }
}
