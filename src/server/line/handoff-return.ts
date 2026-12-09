import type { LinePersona } from "./login-token";
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Syntax allowlist only. Portal readers still authorize the logged-in org, party, source and version. */
export function handoffReturnPath(persona: LinePersona, value: string | undefined): string | null {
 if (!value || value.length > 500 || /[%\\#\r\n]/.test(value) || !value.startsWith("/") || value.startsWith("//")) return null;
 const [path, query = ""] = value.split("?");
 if (value.split("?").length > 2) return null;
 const params = new URLSearchParams(query);
 if ([...params.keys()].length !== new Set(params.keys()).size) return null;
 const exact = (keys: string[]) => [...params.keys()].every(k => keys.includes(k)) && keys.every(k => params.has(k));
 const id = (key: string) => new RegExp(`^${uuid}$`, "i").test(params.get(key) ?? "");
 if (persona === "tenant" && path === "/t/pay" && exact(["lease", "payment", "month"]) && id("lease") && id("payment") && /^\d{4}-(0[1-9]|1[0-2])$/.test(params.get("month")!)) return value;
 if (persona === "tenant" && new RegExp(`^/t/handover/${uuid}$`, "i").test(path) && exact(["phase", "version"]) && id("version") && ["move_in", "move_out"].includes(params.get("phase")!)) return value;
 if (persona === "owner" && path === "/o" && exact(["property", "ticket", "version"]) && id("property") && id("ticket") && id("version")) return value;
 // B-120b: existing signing routes; the portal authorizes the party/version.
 if (persona === "tenant" && path === "/t/lease" && exact(["caseId", "versionId"]) && id("caseId") && id("versionId")) return value;
 if (persona === "owner" && new RegExp(`^/o/leases/${uuid}/esign$`, "i").test(path) && exact(["caseId", "versionId"]) && id("caseId") && id("versionId")) return value;
 return null;
}
