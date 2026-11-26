// Presentation only: use the same environment/live-org/authority admission as the readers.
import { brandV3EnabledForOrg } from "../brand-v3";
import type { Session } from "../types";
import { esignAvailableFor, esignEnabled, management } from "./access";

export async function esignV3PresentationFor(session: Session, deps = {
  enabled: esignEnabled, brand: brandV3EnabledForOrg, org: esignAvailableFor,
}): Promise<boolean> {
  if (!deps.enabled() || !management(session)) return false;
  try { return await deps.brand(session.orgId) && await deps.org(session); }
  catch { return false; }
}
