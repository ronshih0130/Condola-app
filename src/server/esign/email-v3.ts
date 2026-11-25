import { matchesEmailCode } from './email';

type Binding = { caseId: string; versionId: string; signerId: string; email: string; issuedAt: string };
export function emailCodeKeyReady(secret = process.env.ESIGN_EMAIL_SECRET ?? '') {
  return new TextEncoder().encode(secret).length >= 32;
}
/** Rejection sampling: only a multiple of 1,000,000 uint32 values is accepted. */
export async function emailCodeV3(binding: Binding, secret = process.env.ESIGN_EMAIL_SECRET ?? '') {
  if (!emailCodeKeyReady(secret)) throw new Error('Email code unavailable');
  binding = { ...binding, email: binding.email.trim().toLowerCase() };
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  for (let counter = 0; ; counter++) {
    const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(JSON.stringify(['condola-esign-email-v3-six-digit', binding, counter])));
    const words = new DataView(digest);
    for (let offset = 0; offset < digest.byteLength; offset += 4) {
      const value = words.getUint32(offset, false);
      if (value < 4_294_000_000) return String(value % 1_000_000).padStart(6, '0');
    }
  }
}
export function matchesEmailCodeV3(expected: string, response: string) {
  const normalized = response.replace(/[０-９]/g, (n) => String(n.charCodeAt(0) - 0xff10)).replace(/\s/g, '');
  return matchesEmailCode(expected, normalized);
}
