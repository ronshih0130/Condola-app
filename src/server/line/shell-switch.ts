import { cookies } from "next/headers";
import { unifiedEntryAdmission } from "./entry";
import { browserProof } from "./login-routes";
import { readLineSwitchView, type LineSwitchView } from "./switch";

/** PLT-34-AC4: read-only RSC initial sheet after portal admission. OFF reads no cookies/input.
 * Missing/expired proof is refreshed by the existing same-origin switch GET after hydration.
 */
export async function readLineSwitchForShell(): Promise<LineSwitchView | null> {
 const admission = await unifiedEntryAdmission().catch(() => null); if (!admission) return null;
 try {
  const jar = await cookies();
  const request = new Request("https://line-shell.invalid/", { headers: { cookie: jar.toString() } });
  return await readLineSwitchView(request, admission, browserProof(request));
 } catch { return null; }
}
