import { parseStampSvg, stampSha256, type StampArtInput, type StampView, type StampWriteResult } from "./b065-stamp";
import { formatTaipei } from "./time";
import { logStampFailure } from "./b065-stamp-errors";

/** Only display the current validated generated art and actual generated consent history. No canonical inputs leave the server. */
export type AccountStampPresentation =
  | { state: "none" }
  | { state: "generated"; image: string; sha256: string; history: string[]; emptyHistory: boolean }
  | { state: "hidden" } | { state: "error" };
export function accountStampPresentation(view: StampView): AccountStampPresentation {
  if (!view || !Array.isArray(view.consents)) return { state: "error" };
  if (view.state === "none" && view.current === null) return { state: view.consents.length === 0 ? "none" : "error" };
  if (!view.current || view.state === "none") return { state: "error" };
  if (view.current.source === "uploaded") return { state: "hidden" };
  if (view.current.source !== "generated" || !["generated", "consented", "stale"].includes(view.state)) return { state: "error" };
  const svg = parseStampSvg(view.current.svg);
  if (!svg || stampSha256(svg) !== view.current.sha256) return { state: "error" };
  const history = view.consents.flatMap((row) => {
    if (!row || row.source !== "generated" || row.kind !== "consented" || typeof row.consentedAt !== "string") return [];
    const at = formatTaipei(row.consentedAt);
    return at ? [at] : [];
  });
  return { state: "generated", image: `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`,
    sha256: view.current.sha256, history, emptyHistory: history.length === 0 };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function parseAccountStampRequest(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 || !("requestId" in value)) return null;
  return typeof value.requestId === "string" && UUID.test(value.requestId) ? value.requestId : null;
}

export type AdmittedAccountStamp = { orgId: string; view: StampView };
type GenerateDeps = {
  admit: () => Promise<AdmittedAccountStamp | null>;
  generate: (view: StampView) => Promise<StampArtInput>;
  save: (orgId: string, input: StampArtInput & { requestId: string }) => Promise<StampWriteResult>;
  invalidGeneration: (error: unknown) => boolean;
  denied: (error: unknown) => boolean;
};
type Outcome = { http: 200 | 400 | 404 | 409 | 503; status?: "recorded" | "unchanged" | "rejected_invalid" | "busy" | "rejected_conflict" };
const deniedResult: Outcome = { http: 404 };
const invalid: Outcome = { http: 400, status: "rejected_invalid" };
const conflict: Outcome = { http: 409, status: "rejected_conflict" };
const unavailable: Outcome = { http: 503, status: "busy" };

/** The only automatic retry is an explicit pre-write stale refusal. No fresh hidden request ID, no consent. */
export async function generateAccountStamp(admitted: AdmittedAccountStamp, requestId: string, deps: GenerateDeps): Promise<Outcome> {
  let current = admitted;
  for (let attempt = 0; attempt < 2; attempt++) {
    const view = current.view;
    const presentation = accountStampPresentation(view);
    if (presentation.state === "hidden") return conflict;
    if (presentation.state === "error") {
      console.error({ event: "b065_stamp_route", stage: "presentation", cls: "stored_art_invalid", status: 503, sqlstate: null, errClass: "other" });
      return unavailable;
    }
    if (!view.inputsFit || !view.inputs || !view.inputsSha256 || !/^[a-f0-9]{64}$/.test(view.inputsSha256)) return invalid;
    let result: StampWriteResult;
    let stage: "generate" | "save" = "generate";
    try {
      const art = await deps.generate(view);
      stage = "save";
      result = await deps.save(current.orgId, { ...art, requestId });
    } catch (error) {
      const outcome = deps.denied(error) ? deniedResult : deps.invalidGeneration(error) ? invalid : unavailable;
      logStampFailure("b065_stamp_route", stage, error, outcome.http);
      return outcome;
    }
    if (result.status === "recorded" || result.status === "unchanged") return { http: 200, status: result.status };
    if (result.status === "rejected_invalid") return invalid;
    if (result.status === "busy") {
      console.error({ event: "b065_stamp_route", stage: "save", cls: "busy", status: 503, sqlstate: null, errClass: "other" });
      return unavailable;
    }
    if (result.status !== "rejected_stale" || attempt !== 0) return conflict;
    // Same request and cookie/account admission; re-read canonical inputs, not client inputs. P3 uploaded writing remains absent.
    let refreshed: AdmittedAccountStamp | null;
    try { refreshed = await deps.admit(); } catch { return deniedResult; }
    if (!refreshed || refreshed.orgId !== admitted.orgId) return deniedResult;
    current = refreshed;
  }
  return conflict;
}
