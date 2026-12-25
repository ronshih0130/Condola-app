import type { RequestMeta, SignInStep } from "./auth";
import type { acceptInvite, describeInviteForPage } from "./auth";
import { TERMS_CHANGED } from "../lib/shown-terms";

/**
 * B-005 S1 — 「登入並加入」 behind actionAcceptInviteV3 (R17-ACCEPT-EMAIL, PLT-56-AC6), kept free of Next
 * request APIs so it can be tested with stubs. The action supplies the dependencies and performs the cookie and
 * redirect side effects. A new account comes with a code (PLT-81, join-by-code.ts), never through here.
 * Order (design note r3 §2.1, §4; Codex S1 r1):
 * 1. a form of an earlier release, without the code step, is loaded anew before anything is read;
 * 2. the invitation's own organization must have brand_v3 ON (fail closed: OFF, a failed lookup, or any
 *    non-owner/tenant view sends the visitor back to /accept/<token>, where the unchanged page decides);
 * 3. the same acceptInvite path as actionAccept, sign-in only.
 */
export type InviteAcceptV3Deps = {
  describe: typeof describeInviteForPage;
  accept: typeof acceptInvite;
  meta: () => Promise<RequestMeta>;
  currentEmail: () => Promise<string>;
};

export type InviteAcceptV3Outcome =
  | { kind: "redirect"; to: string }
  | { kind: "team" }
  | { kind: "challenge"; step: SignInStep["step"]; challengeId: string; destination: string }
  | { kind: "session"; token: string; destination: string | null; orgId?: string };

const FIELD_ERRORS = new Set(["weak", "email", "auth", "timeout", "bound", "failed", "account", "staff_account"]);

function field(value: FormDataEntryValue | null) {
  return String(value ?? "").trim();
}

export async function acceptInviteV3Core(formData: FormData, deps: InviteAcceptV3Deps): Promise<InviteAcceptV3Outcome> {
  const token = field(formData.get("token"));
  const mode = field(formData.get("mode")) === "signin" ? "signin" : "create";
  // Keep Email validation failures on the token-free PLT-75 return page.
  const alias = field(formData.get("lineReturn"));
  const page = `/accept/${/^line-[a-f0-9]{24}$/.test(alias) ? alias : encodeURIComponent(token)}`;
  const back = (error?: string): InviteAcceptV3Outcome => ({ kind: "redirect", to: `${page}?mode=${mode}${error ? `&error=${error}` : ""}` });
  if (mode === "create") return back(TERMS_CHANGED);
  const password = field(formData.get("password"));
  const meta = await deps.meta();
  let described: Awaited<ReturnType<InviteAcceptV3Deps["describe"]>>;
  try {
    described = await deps.describe(token, meta);
  } catch {
    return { kind: "redirect", to: page };
  }
  if (described.view.kind === "team_member") return { kind: "team" };
  if (described.view.state !== "ready" || described.page?.brandV3 !== true || (described.view.kind !== "owner" && described.view.kind !== "tenant")) {
    return { kind: "redirect", to: page };
  }
  const result = await deps.accept(token, "", password, "", meta, field(formData.get("email")), await deps.currentEmail(), false, true);
  if (!result.ok) {
    if (result.kind === "team_member") return { kind: "team" };
    if ("step" in result) return { kind: "challenge", step: result.step, challengeId: result.challengeId, destination: result.destination };
    return back(FIELD_ERRORS.has(result.error) ? result.error : undefined);
  }
  return { kind: "session", token: result.token, destination: "destination" in result && result.destination ? result.destination : null,
    ...("orgId" in result && result.orgId ? { orgId: result.orgId } : {}) };
}
