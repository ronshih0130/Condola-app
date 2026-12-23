import { createHash } from "node:crypto";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { assertPerm } from "./perms";
import { rowKey, todayMineRows, type TodayRow, type TodaySnoozes, type TodayTurns } from "../lib/b3-today";
import {
  SNOOZE_CANDIDATE_LIMIT, SNOOZE_CHOICES, SNOOZE_KEY, snoozable, snoozeChoices, snoozeCount, snoozeDueDate, snoozeFacts,
  snoozeRef, snoozeRefusedKey, type SnoozeChoice,
} from "../lib/b077-today-snooze";
import type { Session } from "./types";

/**
 * B-077 / MGT-142-AC1…AC9 (design note r3.1, Codex r4 PASS): 今天「稍後再說」, per viewer. One gateway call per read,
 * save or clear: app.b077_snooze_list / _save / _clear repeat their own admission (env/live tuple, live session,
 * native admin/manager/accountant with dash.view, not paused). The client sends only a row key and a choice; the
 * digest, count, lease and due date always come from this server's own re-read. Nothing is sent outbound.
 */
export type SnoozeCandidate = { key: string; digest: string; count: number | null; ref: string | null };
export type SnoozeResult =
  | { ok: true; status: "saved"; until: string } | { ok: true; status: "cleared" }
  | { ok: false; reason: "refused" | "invalid" | "forbidden" | "failed" };
type Deps = { transaction?: typeof svc };
type SaveDeps = Deps & { turns: (session: Session) => Promise<TodayTurns> };

/** MGT-142-AC3: SHA-256 of the row's stable turn facts (never computed from client input). */
export function snoozeFactDigest(item: TodayRow): string | null {
  const facts = snoozeFacts(item);
  return facts === null ? null : createHash("sha256").update(facts).digest("hex");
}
/** The viewer's snoozable 輪到你 rows among the reader-returned rows, before the overview cap. */
export function snoozeCandidates(turns: TodayTurns): { item: TodayRow; candidate: SnoozeCandidate }[] {
  return todayMineRows(turns).flatMap(item => {
    const digest = snoozable(item) ? snoozeFactDigest(item) : null;
    return digest ? [{ item, candidate: { key: rowKey(item), digest, count: snoozeCount(item), ref: snoozeRef(item) } }] : [];
  });
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
function sqlDenied(error: unknown): boolean {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === "42501" || e?.cause?.code === "42501";
}
const denied = (error: unknown) => sqlDenied(error) || (error instanceof FlowError && error.key === "errors.forbidden");
async function admitted(input: Session): Promise<Session> {
  const session = await guardEffectiveSession(input, "dash.view");
  assertPerm(session, "dash.view");
  if (session.kind !== "staff" || session.needsSandbox || !session.orgId || !session.liveOrgId || !session.sessionId
    || !["live", "sandbox"].includes(session.environment)) throw new FlowError("errors.forbidden");
  return session;
}
function scoped(session: Session) {
  return async (client: import("pg").Client) => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
  };
}

export function parseSnoozeList(value: unknown): TodaySnoozes {
  const v = value as { today?: unknown; matched?: unknown } | null;
  if (!v || typeof v !== "object" || typeof v.today !== "string" || !DAY.test(v.today) || !Array.isArray(v.matched)) throw new Error("Invalid snooze list");
  const seen = new Set<string>();
  for (const row of v.matched as { key?: unknown; until?: unknown }[]) {
    if (!row || typeof row.key !== "string" || !SNOOZE_KEY.test(row.key) || typeof row.until !== "string" || !DAY.test(row.until)
      || row.until <= v.today || seen.has(row.key)) throw new Error("Invalid snooze row");
    seen.add(row.key);
  }
  return { state: "ready", today: v.today, matched: (v.matched as { key: string; until: string }[]).map(({ key, until }) => ({ key, until })) };
}

/** MGT-142-AC2/AC3/AC7/AC9: the matched snoozes among the current candidates. Throws on any failure (the caller fails open). */
export async function readTodaySnoozes(input: Session, candidates: SnoozeCandidate[],
  /** begun: the caller's transaction already carries scoped()'s limits and company (今天 shares one). */
  deps: Deps & { begun?: boolean } = {}): Promise<TodaySnoozes> {
  const session = await admitted(input);
  if (!candidates.length) return { state: "ready", today: null, matched: [] };
  if (candidates.length > SNOOZE_CANDIDATE_LIMIT) throw new Error("Too many snooze candidates");
  return (deps.transaction ?? svc)(session.userId, async client => {
    if (!deps.begun) await scoped(session)(client);
    const row = (await client.query<{ result: unknown }>(
      "SELECT app.b077_snooze_list($1::uuid,$2::uuid,$3::text,$4::uuid,$5::jsonb) AS result",
      [session.orgId, session.liveOrgId, session.environment, session.sessionId, JSON.stringify(candidates)])).rows[0];
    if (!row) throw new Error("Missing snooze list");
    return parseSnoozeList(row.result);
  });
}

function keyOf(input: unknown): string | null {
  const key = (input as { key?: unknown } | null)?.key;
  return typeof key === "string" && key.length <= 200 ? key : null;
}

/** MGT-142-AC1/AC5/AC6/AC8/AC9 「稍後再說」. */
export async function saveTodaySnooze(input: Session, body: unknown, deps: SaveDeps): Promise<SnoozeResult> {
  try {
    const session = await admitted(input);
    const key = keyOf(body), choice = (body as { choice?: unknown } | null)?.choice;
    if (!key || !SNOOZE_CHOICES.includes(choice as SnoozeChoice)) return { ok: false, reason: "invalid" };
    // AC5 / AC8: never a payment report waiting for the company, 待你回覆 or an 等別人 row; no DB call at all.
    if (snoozeRefusedKey(key)) return { ok: false, reason: "refused" };
    if (!SNOOZE_KEY.test(key)) return { ok: false, reason: "invalid" };
    // The row must be in the viewer's own 輪到你 right now (a stale tab, another viewer's row, a row now in 等別人).
    const turns = await deps.turns(session);
    const found = snoozeCandidates(turns).find(x => x.candidate.key === key);
    if (!found) return { ok: false, reason: "refused" };
    const today = turns.snoozes?.state === "ready" ? turns.snoozes.today : null;
    const due = snoozeDueDate(found.item);
    // Without a known today the server decides the 8-day rule (AC9 Q51); otherwise the page's own choices apply.
    const allowed = today ? snoozeChoices(found.item, today) : [...snoozeChoices(found.item, null), ...(due ? ["before_due" as const] : [])];
    if (!allowed.includes(choice as SnoozeChoice)) return { ok: false, reason: "invalid" };
    const { candidate } = found;
    const result = await (deps.transaction ?? svc)(session.userId, async client => {
      await scoped(session)(client);
      return (await client.query<{ result: { status?: unknown; until?: unknown } | null }>(
        "SELECT app.b077_snooze_save($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::uuid,$7::text,$8::integer,$9::text,$10::date) AS result",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, key, candidate.ref, candidate.digest, candidate.count,
          choice, choice === "before_due" ? due : null])).rows[0]?.result ?? null;
    });
    if (result?.status === "saved" && typeof result.until === "string" && DAY.test(result.until)) return { ok: true, status: "saved", until: result.until };
    if (result?.status === "refused") return { ok: false, reason: "refused" };
    if (result?.status === "invalid") return { ok: false, reason: "invalid" };
    logServerError("b077_snooze_save", new Error(`Unexpected snooze result ${String(result?.status)}`));
    return { ok: false, reason: "failed" };
  } catch (error) {
    if (denied(error)) return { ok: false, reason: "forbidden" };
    logServerError("b077_snooze_save", error);
    return { ok: false, reason: "failed" };
  }
}

/** MGT-142-AC4 「現在放回來」. */
export async function clearTodaySnooze(input: Session, body: unknown, deps: Deps = {}): Promise<SnoozeResult> {
  try {
    const session = await admitted(input);
    const key = keyOf(body);
    if (!key || !SNOOZE_KEY.test(key)) return { ok: false, reason: "invalid" };
    const result = await (deps.transaction ?? svc)(session.userId, async client => {
      await scoped(session)(client);
      return (await client.query<{ result: { status?: unknown } | null }>(
        "SELECT app.b077_snooze_clear($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text) AS result",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, key])).rows[0]?.result ?? null;
    });
    if (result?.status === "cleared") return { ok: true, status: "cleared" };
    if (result?.status === "invalid") return { ok: false, reason: "invalid" };
    logServerError("b077_snooze_clear", new Error(`Unexpected snooze result ${String(result?.status)}`));
    return { ok: false, reason: "failed" };
  } catch (error) {
    if (denied(error)) return { ok: false, reason: "forbidden" };
    logServerError("b077_snooze_clear", error);
    return { ok: false, reason: "failed" };
  }
}
