import { AsyncLocalStorage } from 'node:async_hooks';
import type { Session } from './types';

// Pinned legacy readers build {orgId, environment} themselves. Their existing
// guard is the non-pinned seam: carry the original kind across await/after(),
// never in a process-global user map. This context can only narrow authority.
const execution = new AsyncLocalStorage<Session | undefined>();
export function rememberTenantSession(session: Session | null | undefined) {
  execution.enterWith(session?.kind === 'tenant' ? { ...session } : undefined);
}
export function tenantExecutionSession(userId: string) {
  const session = execution.getStore();
  return session?.userId === userId ? session : undefined;
}
