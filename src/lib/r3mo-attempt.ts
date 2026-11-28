import { R3MO_COPY as c } from '../i18n/lanes/brand-v3-r3mo';

/**
 * Only an unknown outcome keeps an idempotent command frozen: a missing reply, or the server's
 * `failed` reason (thrown COMMIT, or a committed answer that failed to parse). Retrying with the
 * same request ID then replays instead of writing twice. Every other reply is definitive.
 */
export function isUnknownOutcome(result:unknown) {
 return typeof result==='object'&&result!==null&&(result as {reason?:unknown}).reason==='failed';
}
export async function settleAttempt<T, R>(attempt:{current:T|null}, create:()=>T, send:(command:T)=>Promise<R>) {
 const command=attempt.current??=create();
 const result=await send(command);
 if(!isUnknownOutcome(result))attempt.current=null;
 return {command,result};
}

/** A server refusal is distinguishable from transport failure at the child retry boundary. */
export class DefinitiveReplyError extends Error {
 constructor(readonly reply:{reason?:string;status?:string}) {
  super((reply.reason??reply.status)==='limit'?c.uploadLimit:c.saveFailed);
 }
}
