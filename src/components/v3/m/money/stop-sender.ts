import type { StopKind, StopResult } from "../../../../server/b124-lease-end";

/**
 * R11-STOP-COLLECT request keys (MGT-157-AC8; Codex code r1 BLOCKING 1). Kept free of React so the lifecycle is tested.
 *
 * One request key lives until a DEFINITE outcome: it is kept through every ambiguous failure (a thrown send, a lost
 * response, the server's `retry`), and through edits made after one, so a send whose commit landed but whose reply
 * was lost replays instead of stopping a bill that became collectible since. app.b124_stop_bill answers a retry of
 * the same key and payload with the stored result; the same key with an edited payload after an ambiguous failure is
 * refused (42501 → `forbidden`), which here means the earlier send landed: `landed` (refresh, the row shows it).
 * A definite refusal (`ineligible`, `invalid`, `off`, a first-try `forbidden`) and a success end the key.
 */
export type StopOutcome = "saved" | "landed" | "refused" | "retry" | "busy";
export type StopSend = { leaseId: string; month: string; kind: StopKind; reason: string };

export function createStopSender(submit: (input: unknown) => Promise<StopResult>, newKey: () => string = () => globalThis.crypto.randomUUID()) {
  let key: string | null = null, ambiguous = false, busy = false;
  return {
    get key() { return key; },
    get busy() { return busy; },
    async send(input: StopSend): Promise<StopOutcome> {
      if (busy) return "busy";
      busy = true;
      if (!key) key = newKey();
      const requestId = key;
      try {
        let result: StopResult;
        try { result = await submit({ ...input, requestId }); } catch { ambiguous = true; return "retry"; }
        if (result.ok) { key = null; ambiguous = false; return "saved"; }
        if (result.reason === "retry") { ambiguous = true; return "retry"; }
        const landed = result.reason === "forbidden" && ambiguous;
        key = null; ambiguous = false;
        return landed ? "landed" : "refused";
      } finally { busy = false; }
    },
  };
}
