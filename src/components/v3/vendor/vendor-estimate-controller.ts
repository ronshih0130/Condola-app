/**
 * B-066 estimate submit / retry, kept free of React so it is unit-tested with a fake writer (Codex code r1 SHOULD 1).
 * The B-026 writer replays a request id only for the identical payload; a changed payload under the same id is a
 * conflict. So:
 * - a retry of an unchanged draft replays the exact original payload under the same request id;
 * - an edited draft after an unknown outcome first reconciles the original (exact payload, same id), and only then
 *   is sent as a new submission with a new id, against the head the original left;
 * - a known outcome (recorded, conflict, invalid) ends that request id; the next submission gets a new one;
 * - nothing here drops the vendor's draft: the caller keeps it on every outcome except recorded.
 */
type Fetch = (input: string, init: RequestInit) => Promise<Response>;
export type EstimateDraft = { amountMinor: string; workScope: string };
export type EstimateOutcome = "recorded" | "conflict" | "invalid" | "failed" | "busy";
type Attempt = { requestId: string; expectedHeadId: string | null; draft: EstimateDraft };
type Sent = { outcome: "recorded" | "conflict" | "invalid" | "failed"; versionId?: string };

export function createEstimateSubmitter(deps: {
  fetch: Fetch; token: string; currency: string; minorUnit: number; headId: string | null; firstRequestId: string;
  newId?: () => string;
}) {
  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());
  let head = deps.headId;
  let firstUsed = false;
  /** The last attempt whose outcome is unknown (network failure, busy, server error); null once it is known. */
  let attempt: Attempt | null = null;
  let busy = false;
  const same = (a: EstimateDraft, b: EstimateDraft) => a.amountMinor === b.amountMinor && a.workScope === b.workScope;
  const fresh = (draft: EstimateDraft): Attempt => {
    const requestId = firstUsed ? newId() : deps.firstRequestId;
    firstUsed = true;
    return { requestId, expectedHeadId: head, draft };
  };

  async function send(a: Attempt): Promise<Sent> {
    try {
      const response = await deps.fetch("/api/vendor-estimate", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: deps.token, requestId: a.requestId, expectedHeadId: a.expectedHeadId, amountMinor: a.draft.amountMinor,
          currency: deps.currency, minorUnit: deps.minorUnit, workScope: a.draft.workScope, evidence: [] }),
      });
      const data = await response.json().catch(() => null) as { status?: string; version_id?: unknown } | null;
      if (response.ok && data?.status === "recorded") {
        return { outcome: "recorded", versionId: typeof data.version_id === "string" ? data.version_id : undefined };
      }
      if (response.status === 409 || data?.status === "rejected_conflict") return { outcome: "conflict" };
      if (response.status === 400 || data?.status === "rejected_invalid") return { outcome: "invalid" };
      return { outcome: "failed" };
    } catch {
      return { outcome: "failed" };
    }
  }

  return {
    get busy() { return busy; },
    /** The unreconciled attempt, if any (for tests and diagnostics). */
    get pending() { return attempt; },
    async submit(draft: EstimateDraft): Promise<EstimateOutcome> {
      if (busy) return "busy";
      busy = true;
      try {
        if (attempt && !same(attempt.draft, draft)) {
          // The vendor edited after an unknown outcome: settle the original first, exactly as it was sent.
          const earlier = await send(attempt);
          if (earlier.outcome === "failed") return "failed";
          if (earlier.outcome === "recorded") {
            if (!earlier.versionId) { attempt = null; return "conflict"; }
            head = earlier.versionId;
          }
          attempt = null;
          if (earlier.outcome === "conflict") return "conflict";
          // recorded: the edit becomes the next version on top of it; invalid: nothing was stored, head unchanged.
        }
        attempt ??= fresh(draft);
        const result = await send(attempt);
        if (result.outcome === "failed") return "failed"; // unknown: the same attempt is replayed next time
        attempt = null;
        if (result.outcome === "recorded" && result.versionId) head = result.versionId;
        return result.outcome;
      } finally {
        busy = false;
      }
    },
  };
}

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;
const DRAFT_KEY = "b066-estimate-draft";
export type TypedDraft = { amount: string; scope: string };

/**
 * On a conflict the page must reload to learn the current head. The typed draft is kept across that reload in
 * sessionStorage (this tab only), tied to the page path. false: storage is unavailable, so the caller must not reload.
 */
export function persistDraft(storage: Storage | null, path: string, draft: TypedDraft): boolean {
  try {
    if (!storage) return false;
    storage.setItem(DRAFT_KEY, JSON.stringify({ path, amount: draft.amount, scope: draft.scope }));
    return true;
  } catch {
    return false;
  }
}

/** The draft kept for this page path, removed once read; null when none, malformed, for another page, or unavailable. */
export function restoreDraft(storage: Storage | null, path: string): TypedDraft | null {
  try {
    if (!storage) return null;
    const raw = storage.getItem(DRAFT_KEY);
    if (raw === null) return null;
    storage.removeItem(DRAFT_KEY);
    const value = JSON.parse(raw) as { path?: unknown; amount?: unknown; scope?: unknown };
    return value.path === path && typeof value.amount === "string" && typeof value.scope === "string"
      ? { amount: value.amount, scope: value.scope } : null;
  } catch {
    return null;
  }
}
