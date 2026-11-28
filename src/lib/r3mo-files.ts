import { R3MO_COPY as c } from '../i18n/lanes/brand-v3-r3mo';
import { DefinitiveReplyError } from './r3mo-attempt';
import type { R3moCommand } from '../server/b011-r3mo';
export const R3MO_ENDPOINT='/api/settlement-r3mo';
export function evidenceProblem(file: Pick<File,'type'|'size'>, count=0):string|null {
 if(count>=8)return c.uploadLimit;
 if(!['image/jpeg','image/png','image/webp','application/pdf'].includes(file.type))return c.uploadType;
 if(file.size<1||file.size>5*1024*1024)return c.uploadSize;
 return null;
}
export type FileReply={ok?:boolean;status?:string;intentId?:string;revision?:string;reason?:string;remainingRefundMinor?:string;lastEditorName?:string;items?:HandoverPhoto[]|null};
export type HandoverPhoto={recordId:string;versionId:string;attachmentId:string;fileName:string;mime:string;size:number};
export async function r3moPost(command:R3moCommand, signal?:AbortSignal):Promise<FileReply>{
 const response=await fetch(R3MO_ENDPOINT,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(command),signal});
 const reply:FileReply=await response.json();
 if(!response.ok&&!(reply.ok===false&&typeof reply.reason==='string'))throw Error('write failed');
 if(typeof reply.ok!=='boolean')throw Error('unknown write outcome');
 return reply;
}
export async function uploadR3moFile(file:File,target:{leaseId:string;settlementId:string;lineId?:string;expectedRevision?:string},requestId:string,signal:AbortSignal){
 const meta={...target,requestId,fileName:file.name,mime:file.type,size:file.size};
 const prepared=await r3moPost(target.lineId?{action:'prepareUpload',form:{...meta,lineId:target.lineId,expectedRevision:target.expectedRevision??''}}:{action:'prepareRefundProof',form:meta},signal);
 if(!prepared.ok)throw new DefinitiveReplyError(prepared);
 if(!prepared.intentId)throw Error(c.saveFailed);
 const q=new URLSearchParams({...target,intentId:prepared.intentId,...(!target.lineId?{action:'refundProof'}:{})});
 const response=await fetch(`${R3MO_ENDPOINT}?${q}`,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file,signal});
 if(!response.ok||(await response.json()).status!=='uploaded')throw Error(c.saveFailed);
 return prepared.intentId;
}
