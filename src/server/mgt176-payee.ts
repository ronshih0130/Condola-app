import { svc } from "./db";
import { guardEffectiveSession, requireEffectivePerm } from "./b017-custom-role-governance";
import type { Session } from "./types";
import type { PayeeAccount } from "./payee-rules";
import { validUuid } from "./payee-rules";

export type PayeeMode = "company" | "owner" | "inherit";
export type M176Account = PayeeAccount & { ownerName?: string; propertyId?:string|null };
export type M176StaffView = {
  status: "ok"; name: string; canEdit: boolean; accounts: M176Account[]; owners: {id:string;name:string}[];
  mode: PayeeMode; resolvedMode: PayeeMode | null; accountId: string | null; previous: M176Account | null; inherited: M176Account | null; company: M176Account | null;
  version: number | null; latest: string | null; country: string; coowned: boolean; missing: boolean;
};
export type M176PortalView = {
  status: "ok"; accounts: M176Account[]; rows: { id: string; name: string; accountId: string; version: number }[];
  logs: {line:string;staff:boolean}[]; ownerId: string; country: string;
};
export type M176TenantView = { status: "ok"; account: PayeeAccount | null; noticeMonth: number | null };
export type M176Answer = { status: string; [key: string]: unknown };
export const M176_FLAG = "mgt176_payee_s1";
export async function m176Enabled(s: Pick<Session,"orgId"|"userId">): Promise<boolean> {
  try {
    return await svc(s.userId, async c => (await c.query<{enabled:boolean}>(
      "SELECT app.m176_enabled($1::uuid) enabled", [s.orgId])).rows[0]?.enabled === true);
  } catch { return false; }
}
export function m176Admitted(s: Session, write: boolean) {
  return s.kind === "owner" || (s.kind === "staff" && (write ? s.role === "admin" : ["admin","manager","accountant"].includes(s.role ?? "")));
}

type Operation = "read"|"portal"|"tenant"|"save"|"add";
type Perm = "settings.edit"|"props.view"|null;
async function callOn(s:Session,op:Operation,kind:string,target:string|null,body:object,perm:Perm):Promise<M176Answer>{
  return svc(s.userId,async c=>{
    await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)",[s.orgId,s.environment]);
    const result=(await c.query<{result:M176Answer}>(
      "SELECT app.m176_gateway($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::text,$7::text,$8::uuid,$9::jsonb) result",
      [s.orgId,s.liveOrgId,s.environment,s.sessionId,s.kind,op,kind,target,JSON.stringify(body)])).rows[0]?.result;
    await requireEffectivePerm(c,s,perm);
    return result ?? {status:"unavailable"};
  });
}
export async function m176Call(input: Session, op: Operation, kind: string, target: string|null, body: object = {}): Promise<M176Answer> {
  const write = op === "save" || op === "add";
  if (op === "tenant" ? input.kind !== "tenant" : !m176Admitted(input,write)) return {status:"forbidden"};
  if (target !== null && !validUuid(target)) return {status:"invalid"};
  try {
    if(input.kind==="staff" && write){
      const s=await guardEffectiveSession(input,"settings.edit");
      return await callOn(s,op,kind,target,body,"settings.edit");
    }
    if(input.kind==="staff"){
      const s=await guardEffectiveSession(input,"props.view");
      return await callOn(s,op,kind,target,body,"props.view");
    }
    const s=await guardEffectiveSession(input,null);
    return await callOn(s,op,kind,target,body,null);
  } catch (error) {
    // Do not log DB details or request input; account numbers may be present.
    return {status: (error as {code?:string;key?:string})?.code === "42501" || (error as {key?:string})?.key === "errors.forbidden" ? "forbidden" : "unavailable"};
  }
}
