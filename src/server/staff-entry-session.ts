import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { readSession } from "./session";
import { readEnvChoice } from "./org-scope";
import type { Session } from "./types";

/** MGT-161 AC1: staff-entry pages only; resolved staff/portal sessions add no reads. */
export async function getSession(): Promise<Session> {
  const session = await readSession();
  if (!session) {
    // Only page navigations route to waiting; API/action denial contracts stay unchanged.
    const path = (await headers()).get("x-pathname") || "";
    if (!(await headers()).get("next-action") && ((path === "/m" || path.startsWith("/m/")) || path === "/auth/continue")) {
      const { readSignupIdentity } = await import("./signup");
      const { readOwnSignupAdmission } = await import("./signup-admission");
      const identity = await readSignupIdentity();
      const choice = await readEnvChoice();
      if (identity?.confirmed && (await readOwnSignupAdmission(identity.user_id, choice?.preferred))?.status === "pending") redirect("/signup/waiting");
    }
    redirect("/login");
  }
  return session;
}
