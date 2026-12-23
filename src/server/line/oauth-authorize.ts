import { LINE_SIGN_IN_ONLY } from '../../lib/line-permissions';
import { lineHash } from './login-token';

/** Shared OAuth primitives only. Callers own kind, session, gates and redirect-URI authorization. */
export function lineAuthorizationUrl(input: {
  channelId: string; redirectUri: string; state: string; nonce: string; verifier: string;
  fresh?: boolean; disableAutoLogin?: boolean; addFriend?: boolean; permissions?: string;
}) {
  const url = new URL('https://access.line.me/oauth2/v2.1/authorize');
  url.search = new URLSearchParams({ response_type: 'code', client_id: input.channelId,
    redirect_uri: input.redirectUri, state: input.state, nonce: input.nonce, scope: input.permissions ?? LINE_SIGN_IN_ONLY,
    code_challenge: Buffer.from(lineHash(input.verifier), 'hex').toString('base64url'), code_challenge_method: 'S256',
  }).toString();
  if (input.fresh) url.searchParams.set('max_age', '0');
  if (input.disableAutoLogin) url.searchParams.set('disable_auto_login', 'true');
  if (input.addFriend) url.searchParams.set('bot_prompt', 'normal');
  return url.toString();
}
