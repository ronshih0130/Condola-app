import type { RequestMeta, SignInStep } from "./auth";
import type { acceptInvite, describeInviteForPage } from "./auth";

/**
 * B-005 S1 — the decision logic behind actionAcceptInviteV3 (R17-ACCEPT-EMAIL, PLT-56-AC6), kept free of Next
 * request APIs so it can be tested with stubs. The action supplies the dependencies and performs the cookie and
 * redirect side effects. Order (design note r3 §2.1, §4; Codex S1 r1):
 * 1. create mode: consent and matching passwords are checked before anything is read;
 * 2. the invitation's own organization must have brand_v3 ON (fail closed: OFF, a failed lookup, or any
 *    non-owner/tenant view sends the visitor back to /accept/<token>, where the unchanged page decides);
 * 3. the same acceptInvite path as actionAccept, with the ticked consent and, for 「登入並加入」, sign-in only.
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

const FIELD_ERRORS = new Set(["weak", "email", "auth", "timeout", "bound", "failed", "account"]);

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
  const password = field(formData.get("password"));
  const confirm = field(formData.get("confirm"));
  const consent = formData.get("consent") === "on";
  if (mode === "create" && !consent) return back("consent");
  if (mode === "create" && password !== confirm) return back("mismatch");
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
  // Only here, after the brand_v3 gate, may the portal consent be recorded (Ron PR-074; Codex S1-R05).
  const result = await deps.accept(
    token, "", password, confirm, meta, field(formData.get("email")), await deps.currentEmail(), consent, mode === "signin",
    mode === "create" && consent,
  );
  if (!result.ok) {
    if (result.kind === "team_member") return { kind: "team" };
    if ("step" in result) return { kind: "challenge", step: result.step, challengeId: result.challengeId, destination: result.destination };
    return back(FIELD_ERRORS.has(result.error) ? result.error : undefined);
  }
  return { kind: "session", token: result.token, destination: "destination" in result && result.destination ? result.destination : null,
    ...("orgId" in result && result.orgId ? { orgId: result.orgId } : {}) };
}
