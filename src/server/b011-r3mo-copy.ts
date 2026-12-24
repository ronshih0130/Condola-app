import type { R3moMessage } from '../i18n/lanes/brand-v3-r3mo';
export { R3MO_COPY } from '../i18n/lanes/brand-v3-r3mo';
export type { R3moCopyKey, R3moMessage } from '../i18n/lanes/brand-v3-r3mo';
export function r3moMessage(code: string, read = false): R3moMessage | undefined {
  if (code === 'uploads_pending') return { key: 'uploading' };
  if (code === 'deposit_unrecorded') return { key: 'unrecordedAsk' };
  if (code === 'forbidden') return { key: 'noPermission' };
  if (code === 'failed' || code === 'unavailable') return { key: read ? 'readFailed' : 'saveFailed' };
  // Conflict needs a verified actor name; never invent it or reuse another feature's sentence.
  return undefined;
}
