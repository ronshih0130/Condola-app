import { resolveEmptyCta } from "@/lib/empty-cta";
import { readSetupStep } from "@/server/onboarding-progress";
import type { Session } from "@/server/types";

/** The same offer as 3.0's empty list (ManagementEmptyState), read only when there is nothing to list. */
export async function emptyReportsCta(session: Session) {
  const setup = await readSetupStep(session);
  return resolveEmptyCta({ page: "STMT", setup, can: key => setup.permissions.includes(key) });
}
