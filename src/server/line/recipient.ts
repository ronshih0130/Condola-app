import type { Client } from "pg";
import { svc } from "../db";
import { readLineConfig, type LineEnv } from "./config";
import { providerUserHash } from "./identity-hash";
import { decryptRecipient, encryptRecipient } from "./recipient-crypto";
import type { LineRecipientResolver } from "./rent-pushes";
import { resolveLocalLineSecret } from "./secrets";
import type { SecretResolver } from "./webhook";

type VerifiedRecipient = {
  orgId: string; channelId: string; contactId?: string | null; persona?: string | null;
  providerId: string; subject: string; identityPepper: string; eventAt?: Date;
};

/** Server-only, inside the verified ingress transaction. No caller-supplied
 * hashes: derive B-033's hash and let the gateway compare with the locked binding.
 * A mismatch returns zero. Never propagate provider/DB diagnostics. */
export async function rememberVerifiedRecipientOn(c: Client, input: VerifiedRecipient, env: LineEnv = process.env): Promise<number> {
  if (!/^U[0-9a-f]{32}$/.test(input.subject) || !input.identityPepper) return 0;
  const hash = providerUserHash(input.providerId, input.subject, input.identityPepper);
  const ciphertext = await encryptRecipient(input.subject, { providerId: input.providerId, providerUserHash: hash }, env);
  if (!ciphertext) return 0;
  // A database exception must not poison the caller's verified ingress transaction.
  await c.query("SAVEPOINT b137_recipient_capture");
  try {
    const n = (await c.query<{ n: number }>(
      "SELECT app.b137_recipient_save($1,$2,$3,$4,$5,$6,$7,$8) n",
      [input.orgId, input.channelId, input.contactId ?? null, input.persona ?? null, hash, ciphertext, input.eventAt ?? null, input.providerId],
    )).rows[0].n;
    await c.query("RELEASE SAVEPOINT b137_recipient_capture");
    return n;
  } catch {
    await c.query("ROLLBACK TO SAVEPOINT b137_recipient_capture");
    await c.query("RELEASE SAVEPOINT b137_recipient_capture");
    return 0;
  }
}

type RecipientRow = {
  recipient_id: string; provider_user_hash: string; line_provider_id: string; login_channel_secret_ref: string;
};

/** Server-only. The gateway checks the exact org/contact/link/channel and
 * current verified binding; the raw destination is hash-checked again with
 * the existing secret resolver before being handed to the dispatch lanes.
 * OFF, no row, stale identity, secret failure and database failure all close. */
export function createLineRecipientResolver(
  env: LineEnv = process.env, resolveSecret: SecretResolver = resolveLocalLineSecret, errorLog?: "caller",
): LineRecipientResolver {
  return async input => {
    if (!readLineConfig(env).platformEnabled) return null;
    try {
      const row = await svc(null, async c => {
        try {
          return (await c.query<RecipientRow>(
            "SELECT * FROM app.b137_recipient_get($1,$2,$3,$4)",
            [input.orgId, input.channelId, input.linkId, input.contactId],
          )).rows[0];
        } catch {
          throw new Error("line_recipient_unavailable");
        }
      }, errorLog ? { errorLog } : undefined);
      if (!row || !row.login_channel_secret_ref) return null;
      const subject = await decryptRecipient(row.recipient_id, { providerId: row.line_provider_id, providerUserHash: row.provider_user_hash }, env);
      if (!subject) return null;
      const secrets = await resolveSecret(row.login_channel_secret_ref);
      if (!secrets?.identityPepper ||
        providerUserHash(row.line_provider_id, subject, secrets.identityPepper) !== row.provider_user_hash) return null;
      return { to: subject, identityPepper: secrets.identityPepper };
    } catch { return null; }
  };
}

export const resolveLineRecipient = createLineRecipientResolver();
