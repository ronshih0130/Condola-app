/** Shared contract and captured local transport. This module never performs HTTP. */
export type LineMessage = { type: "text"; text: string };
export type PushRequest = { channelId: string; to: string; messages: readonly LineMessage[]; headers: { "X-Line-Retry-Key": string } };
export type PushOutcome = { status: "accepted" | "duplicateAccepted" | "failed" | "retryable" | "timeout" };
export type PushPreparation =
  | { status: "ready"; submit: () => Promise<PushOutcome> }
  | { status: "suppressed" }
  | { status: "pre_send_failure" };
export interface LineTransport {
  push(req: PushRequest): Promise<PushOutcome>;
  /** Live transport resolves and validates credentials here without sending.
   * Switch refusals are terminal; credential failures can be retried.
   * A ready result's submit function starts HTTP without another credential lookup.
   * Captured/test transports need no credential preparation. */
  preparePush?(req: PushRequest): Promise<PushPreparation>;
  reply(replyToken: string, messages: readonly LineMessage[]): Promise<{ status: "accepted" | "failed" | "timeout" }>;
}
export function createCapturedLineTransport({ mode }: { mode: PushOutcome["status"] }) {
  const calls: ({ method: "push"; request: PushRequest } | { method: "reply"; replyToken: string; messages: readonly LineMessage[] })[] = [];
  const usedTokens = new Set<string>();
  return {
    calls,
    async push(request: PushRequest): Promise<PushOutcome> {
      calls.push({ method: "push", request: structuredClone(request) });
      return { status: mode };
    },
    async reply(replyToken: string, messages: readonly LineMessage[]) {
      calls.push({ method: "reply", replyToken, messages: structuredClone(messages) });
      if (!replyToken || usedTokens.has(replyToken) || mode === "failed") return { status: "failed" as const };
      usedTokens.add(replyToken);
      return { status: mode === "timeout" || mode === "retryable" ? "timeout" as const : "accepted" as const };
    },
  } satisfies LineTransport & { calls: typeof calls };
}
