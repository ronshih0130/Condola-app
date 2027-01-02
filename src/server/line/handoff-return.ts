import type { LinePersona } from "./login-token";
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** The only pages a link may name without a company. `public/line-bootstrap.js` has the same list. */
export const TENANT_PAGES: readonly string[] = ["/t/pay", "/t/pay?report=1", "/t/messages", "/t/repair?new=1"];
/** Syntax allowlist only. Portal readers still authorize the logged-in org, party, source and version. */
export function handoffReturnPath(persona: LinePersona, value: string | undefined): string | null {
 if (!value || value.length > 500 || /[%\\#\r\n]/.test(value) || !value.startsWith("/") || value.startsWith("//")) return null;
 const [path, query = ""] = value.split("?");
 if (value.split("?").length > 2) return null;
 const params = new URLSearchParams(query);
 if ([...params.keys()].length !== new Set(params.keys()).size) return null;
 const exact = (keys: string[]) => [...params.keys()].every(k => keys.includes(k)) && keys.every(k => params.has(k));
 const id = (key: string) => new RegExp(`^${uuid}$`, "i").test(params.get(key) ?? "");
 // PLT-55-AC1: a payment that isn't for one single month. Exactly these two; the page asks the database who may see it.
 if (persona === "tenant" && path === "/t/pay" && exact(["lease", "payment"]) && id("lease") && id("payment")) return value;
 if (persona === "tenant" && path === "/t/pay" && exact(["lease", "payment", "month"]) && id("lease") && id("payment") && /^\d{4}-(0[1-9]|1[0-2])$/.test(params.get("month")!)) return value;
 // TEN-68-AC1: the bill a rent reminder is about. Exactly these three, no other `via`; the page asks the database who may see it.
 if (persona === "tenant" && path === "/t/pay" && exact(["lease", "via", "invoice"]) && id("lease") && id("invoice") && params.get("via") === "n") return value;
 if (persona === "tenant" && new RegExp(`^/t/handover/${uuid}$`, "i").test(path) && exact(["phase", "version"]) && id("version") && ["move_in", "move_out"].includes(params.get("phase")!)) return value;
 if (persona === "tenant" && path === "/t/repair" && exact(["id"]) && id("id")) return value;
 if (persona === "tenant" && TENANT_PAGES.includes(value)) return value;
 // PLT-60/PLT-69: the group helper's three buttons. Fixed paths that name nobody.
 if (persona === "tenant" && ["/t/helper", "/t/repair?new=helper", "/t/repair?view=list"].includes(value)) return value;
 // PLT-78-AC4: the helper's sheet names one group and, for a card, one repair. The page asks the database who may see them.
 if (persona === "tenant" && path === "/t/repair/new" && (exact(["group"]) || exact(["group", "card"]) && id("card")) && id("group")) return value;
 if (persona === "owner" && path === "/o" && exact(["property", "ticket", "version"]) && id("property") && id("ticket") && id("version")) return value;
 // PLT-55-AC8: the payment an owner is asked to confirm. The id is only asked for; the page reads it as this owner, in this company.
 if (persona === "owner" && path === "/o" && exact(["payment"]) && id("payment")) return value;
 // PLT-60: the two pages the helper in a group of owners points to. At most a month, never a home, a person or a report.
 if (persona === "owner" && (value === "/o" || path === "/o/statements" && exact(["month"]) && /^\d{4}-(0[1-9]|1[0-2])$/.test(params.get("month")!))) return value;
 return null;
}
