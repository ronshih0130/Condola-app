import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { brandV3ReadForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from '@/server/consent-gate';
import { getSession } from '@/server/session';
import { closeDirectoryEdit,directoryEditStatus,editDirectoryContact } from '@/server/tenant-directory-edit';
import { readDirectoryEditRequest } from '@/server/tenant-directory-edit-request';

export const dynamic='force-dynamic';
const headers={'Cache-Control':'private, no-store','Vary':'Cookie'};
export async function POST(request:Request){
 const denied=await requireCurrentConsent(undefined,'api');if(denied)return denied;
 const session=await guardEffectiveSession(await getSession(), "tenants.contact");if(session.kind!=='staff')return new Response(null,{status:403,headers});
 const parsed=await readDirectoryEditRequest(request);if(!parsed.ok)return new Response(null,{status:parsed.status,headers});
 const input=parsed.input;
 // The dialog can require the stricter check even through a brand change.
 // Omitting its header cannot opt a 3.0 organization out of the check.
 const dialog=input.mode==='edit' && (request.headers.get("X-Tenant-Editor")==="v3" || await brandV3ReadForOrg(session.orgId));
 const result=input.mode==='edit'?await editDirectoryContact(session,input,dialog?"v3":undefined):input.mode==='close'?await closeDirectoryEdit(session,input.contactId,input.requestId):await directoryEditStatus(session,input.contactId,input.requestId);
 return Response.json(result,{headers});
}
