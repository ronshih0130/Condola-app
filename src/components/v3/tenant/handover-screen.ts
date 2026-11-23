import { tenantHandoverPhase, type TenantHandoverDetail, type TenantHandoverPhaseRow, type TenantHandoverRead } from "../../../server/handover";

/**
 * TEN-58-AC10 routing for /t/handover/[leaseId] (brand_v3): what one read renders.
 *  - a detail (the requested phase, or the only phase when none was requested) → RT-HO for that phase;
 *  - no / unknown phase and both phases → the R10-HO-PHASES list;
 *  - otherwise (no record, or a requested phase without one) → 「還沒有點交紀錄。」.
 */
export type TenantHandoverScreen =
  | { kind: "record"; detail: TenantHandoverDetail }
  | { kind: "list"; phases: TenantHandoverPhaseRow[] }
  | { kind: "empty" };
export function tenantHandoverScreen(data: TenantHandoverRead, phase: unknown): TenantHandoverScreen {
  if (data.detail) return { kind: "record", detail: data.detail };
  if (!tenantHandoverPhase(phase) && data.phases.length > 1) return { kind: "list", phases: data.phases };
  return { kind: "empty" };
}
