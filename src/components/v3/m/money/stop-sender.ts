import type { StopKind, StopReceipt, StopResult } from "../../../../server/b124-lease-end";

/**
 * R11-STOP-COLLECT request keys (MGT-157-AC8; Codex code r1 BLOCKING 1, r2; PENDING-RON PR-059 a). Kept free of React
 * so the lifecycle is tested.
 *
 * One request key lives until the server gives a DEFINITE outcome for that key:
 *  - a success (`stopped` / `already`, replayed or not) → `saved`;
 *  - `ineligible` → `ineligible` (nothing was stopped; the stored receipt says why).
 * Every other answer keeps the key and marks the attempt unresolved: a thrown or lost send, `retry`, `off` (an inner
 * flag lookup can fail after the outer one passed), `forbidden` (a conflict and a real denial look the same),
 * `invalid`, anything unknown.
 *
 * An unresolved attempt is reconciled before anything else is sent: the receipt lookup (app.b124_stop_receipt, the
 * caller's own command by request id) answers what is stored under the key.
 *  - `saved` → success; `ineligible` → the ineligible message (an edited resend never turns either into the other).
 *  - `none` (nothing stored) → a fresh send with the original key.
 *  - anything else (a failed lookup, `forbidden`, `off`, `unknown`) → still unresolved; nothing is sent.
 * So a send whose commit landed but whose reply was lost replays instead of stopping a bill that became collectible
 * since, and success is shown only for a stored success.
 */
export type StopOutcome = "saved" | "ineligible" | "retry" | "busy";
export type StopSend = { leaseId: string; month: string; kind: StopKind; reason: string; invoiceIds: string[] };

export function createStopSender(submit: (input: unknown) => Promise<StopResult>, receipt: (requestId: string) => Promise<StopReceipt>,
  newKey: () => string = () => globalThis.crypto.randomUUID()) {
  let key: string | null = null, unresolved = false, busy = false;
  const end = (outcome: "saved" | "ineligible"): StopOutcome => { key = null; unresolved = false; return outcome; };
  return {
    get key() { return key; },
    get busy() { return busy; },
    get unresolved() { return unresolved; },
    async send(input: StopSend): Promise<StopOutcome> {
      if (busy) return "busy";
      busy = true;
      if (!key) key = newKey();
      const requestId = key;
      try {
        if (unresolved) {
          let stored: StopReceipt;
          try { stored = await receipt(requestId); } catch { return "retry"; }
          if (stored.state === "saved") return end("saved");
          if (stored.state === "ineligible") return end("ineligible");
          if (stored.state !== "none") return "retry";
          // Nothing is stored under this key: a fresh send with the original key.
        }
        let result: StopResult;
        try { result = await submit({ ...input, requestId }); } catch { unresolved = true; return "retry"; }
        if (result.ok) return end("saved");
        if (result.reason === "ineligible") return end("ineligible");
        unresolved = true;
        return "retry";
      } finally { busy = false; }
    },
  };
}
