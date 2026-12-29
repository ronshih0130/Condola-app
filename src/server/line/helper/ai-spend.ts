import { svc } from "../../db";

/** Billionths of a US dollar, so every price is a whole number. claude-haiku-5-5, prompts up to 100,000 tokens (Anthropic's page, 2026-12-22). */
export const NANO_PER_INPUT_TOKEN = 100;
export const NANO_PER_OUTPUT_TOKEN = 500;
export type AiPurpose = "group" | "check" | "direct" | "form" | "owner_group";
export type AiUsage = { input: number; output: number };
export type AiResult = "ok" | "refused" | "cut_short" | "malformed" | "timeout" | "http_error" | "failed";
/** The caps live in the database (app.helper_ai_reserve): US$1 in all, and for owners' groups an amount of their own each month (app.helper_ai_owners_most). */
export interface AiSpend {
  /** Books the most this call can cost. Null = over the cap or closed. Throws = no call either. */
  reserve(purpose: AiPurpose, nano: number): Promise<string | null>;
  /** Corrects the booking from the reported usage. Null usage = unknown, so the full booking stays. */
  settle(id: string, usage: AiUsage | null, ms: number, result: AiResult): Promise<void>;
}
export const aiSpend: AiSpend = {
  reserve: (purpose, nano) => svc(null, async c =>
    (await c.query<{ id: string | null }>("SELECT app.helper_ai_reserve($1,$2) AS id", [purpose, nano])).rows[0].id),
  settle: (id, usage, ms, result) => svc(null, async c => {
    await c.query("SELECT app.helper_ai_settle($1,$2,$3,$4,$5)", [id, usage?.input ?? null, usage?.output ?? null, ms, result]);
  }),
};
