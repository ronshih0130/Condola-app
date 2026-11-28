import { R3MO_COPY as c } from '../i18n/lanes/brand-v3-r3mo';

/** Only a missing reply keeps an idempotent command frozen. Readback is a separate operation. */
export async function settleAttempt<T, R>(attempt:{current:T|null}, create:()=>T, send:(command:T)=>Promise<R>) {
 const command=attempt.current??=create();
 const result=await send(command);
 attempt.current=null;
 return {command,result};
}

/** A server refusal is distinguishable from transport failure at the child retry boundary. */
export class DefinitiveReplyError extends Error {
 constructor(readonly reply:{reason?:string;status?:string}) {
  super((reply.reason??reply.status)==='limit'?c.uploadLimit:c.saveFailed);
 }
}
