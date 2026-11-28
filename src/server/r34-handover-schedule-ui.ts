import { cache } from 'react';
import { brandV3EnabledForOrg } from './brand-v3';
import { DAILY_OPS_FLAG_SQL } from './b057-daily-ops-flags';
import { query } from './db';
import { handoverScheduleStaleMessage, type HandoverScheduleResult } from './r34-handover-schedule';
import { scheduleState, type ScheduleReply } from '../lib/handover-schedule-ui';

/** Presentation only, before identity admission. Same two rollout prerequisites as r34_enabled.
 * Reuse the existing org/platform flag predicate; no business data or authority is granted here. */
async function readHandoverScheduleUiGate(orgId: string): Promise<boolean> {
  if (!await brandV3EnabledForOrg(orgId)) return false;
  try {
    for (const key of ['handover_schedule', 'handover_records']) {
      if ((await query<{ on: boolean }>(DAILY_OPS_FLAG_SQL, [orgId, key])).rows[0]?.on !== true) return false;
    }
    return true;
  } catch { return false; }
}
export const handoverScheduleUiEnabled = cache(readHandoverScheduleUiGate);

/** Explicit server-side allowlist. Never spread a database result across a client boundary. */
export function projectHandoverScheduleReply(result: HandoverScheduleResult): ScheduleReply {
  if (result.status === 'ready') {
    const state = scheduleState(result as ScheduleReply);
    return state.state === 'ready' ? { status: 'ready', ...state.view } : { status: 'error' };
  }
  if (result.status === 'saved' || result.status === 'unchanged') return { status: result.status, revision: result.revision };
  if (result.status === 'stale' || result.status === 'conflict') return { status: result.status, message: handoverScheduleStaleMessage(result) };
  if (result.status === 'invalid') return { status: result.status, key: result.key };
  return { status: result.status };
}
