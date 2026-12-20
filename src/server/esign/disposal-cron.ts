import { svc } from "../db";
import { secretsMatch } from "../cron-auth";

// The database owns the five-year actual-tenancy-end horizon and eligibility.
export function disposalMode(value: string | undefined): "off" | "preview" | "execute" {
  return value === "execute" || value === "preview" ? value : "off";
}

export async function runEsignDisposal(
  presented: string | null,
  secret: string,
  configuredMode: string | undefined,
  run = (dryRun: boolean) => svc(null, async (client) => {
    const result = await client.query<{ eligible: number; blocked: number; disposed: number }>(
      "SELECT * FROM public.esign_disposal_batch($1)", [dryRun],
    );
    return result.rows[0];
  }),
) {
  if (!secret || !presented || !secretsMatch(presented, secret)) {
    return new Response(null, { status: 404 });
  }
  const mode = disposalMode(configuredMode);
  try {
    const counts = await run(mode !== "execute");
    return Response.json({
      mode, eligible: counts.eligible, blocked: counts.blocked, disposed: counts.disposed,
    });
  } catch {
    // DB failures may include evidence identifiers or payloads.
    return Response.json({ error: "esign_disposal_failed" }, { status: 500 });
  }
}
