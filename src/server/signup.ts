import { cookieName } from "@/lib/cookie-names";
import { brandV3SignupEnabled, guardSignupUser, signupCohort, lockSignupUser, signupSchemaReady, SIGNUP_ENTRY_CHECKED } from "./signup-admission";
import { previewPartnerCodeLimited } from "./partner-code-limit";
import { createHash, randomBytes } from "node:crypto";
import type { Client } from "pg";
import { cookies } from "next/headers";
import { writeAudit } from "./audit";
import { createSession, describeReset, normalizeEmail, requestPasswordReset, resetPassword, SESSION_COOKIE, signInChallenge, type RequestMeta, type SignInStep } from "./auth";
import { firmDisplayName, normalizePartnerCode } from "./billing";
import { query, withClient } from "./db";
import { recordFunnel } from "./funnel";
import { redeemPartnerCode } from "./partners";
import { countryByCode } from "@/countries";
import { normalizePhone } from "./lease-rules";
import { passwordAcceptable, passwordIssues } from "./password";
import { endSessionsOn, HAS_PASSWORD, HOLD_LIMIT, markOf, PERSON_MARK, tryAgain } from "./person-lock";
import { seedSandboxForNewFirm } from "./sandbox";
import { writeConsent, type ConsentRepository } from "./consent";
import { passConsentGate } from "./consent-gate";
import {
  signupPartnerDocuments, insertSignupPartnerConsentOn, refuseOtherPartnerText,
  type PartnerRequestMeta, type PartnerRuntime,
} from "./partner-consent";
import { signupConsentMetadata, signupRequestBody, type SignupConsentMetadata } from "./legal-versions";
import { createSignupLink, deliverSignupMail, gateSignupMail, signupMailWaits } from "./signup-mail";
import { closeMovedOn, dropOpenPasswordOn, dropResets, settlePasswordOn, signupPasswordOpen, signupProof } from "./signup-proof";
import { holdMail, mailLimited, mailReady, mailRecipientAllowed, releaseMail, spendHeldAddress, testMailWithheld, type MailHold } from "./mail";
import { gotrueEndpoint, gotrueVerifyBody, parseGotrueUserId, parseSupabaseSignup, signupConfirmUrl, signupMailVia } from "./signup-gotrue";

import { bindUnitQrOn, readUnitQrContext } from "./unit-qr-signup";

const VERIFY_HOURS = 24;
class UnitQrContextUnavailableError extends Error {}

/** GoTrue's default JWT lifetime. supabase/config.toml sets the same value for local Auth. */
export const GOTRUE_JWT_EXPIRY_SECONDS = 3600;

/**
 * Implicit confirm links mint a user JWT. Reject one that is already expired
 * or whose exp - iat is longer than the documented GoTrue JWT expiry.
 * Returns a status only. Callers must not log the token.
 */
export function gotrueAccessTokenLifetime(
  accessToken: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): "ok" | "expired" | "long" | "malformed" {
  const parts = accessToken.split(".");
  if (parts.length !== 3 || !parts[1]) return "malformed";
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { exp?: unknown; iat?: unknown };
    if (typeof payload.exp !== "number" || typeof payload.iat !== "number") return "malformed";
    if (!Number.isFinite(payload.exp) || !Number.isFinite(payload.iat)) return "malformed";
    if (payload.exp <= nowSeconds) return "expired";
    if (payload.exp - payload.iat > GOTRUE_JWT_EXPIRY_SECONDS) return "long";
    return "ok";
  } catch {
    return "malformed";
  }
}

export type SignupError = "duplicate" | "weak" | "mismatch" | "email" | "required" | "consent" | "mail_limit" | "unavailable";
export type SignupMailFlag = "failed" | "wait";

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function newToken() {
  return randomBytes(32).toString("base64url");
}

function supabaseAuth() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/$/, "");
  const anon = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  return { url, anon, service };
}

/** Local and dev can show the confirm link. Staging and production rely on Supabase email. */
export function signupLinksExposed() {
  if (supabaseAuth().url) return false;
  const name = process.env.CONDOLA_ENV?.trim().toLowerCase();
  return name !== "production" && name !== "staging" && name !== "staging-real";
}

type ExistingUser = { id: string; email_confirmed_at: Date | null; has_firm: boolean; encrypted_password: string | null };

/** One connection and one transaction. Each query() used to open its own socket. */
async function inTx<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query("BEGIN");
    try {
      const value = await fn(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

/** The provider's answer to a change of address is missing: whatever the address before has opened, ends. */
async function changeUnknown(userId: string) {
  await dropResets(userId);
  await inTx((client) => endSessionsOn(client, userId));
}

async function findUser(client: Client, email: string) {
  const row = await client.query<ExistingUser>(
    `SELECT u.id::text AS id, u.email_confirmed_at, u.encrypted_password,
            EXISTS (
              SELECT 1 FROM org_members m
                JOIN organizations o ON o.id = m.org_id
               WHERE m.user_id = u.id AND m.status = 'active' AND o.environment = 'live'
            ) AS has_firm
       FROM auth.users u
      WHERE lower(u.email) = lower($1)`,
    [email],
  );
  return row.rows[0] ?? null;
}

async function passwordMatches(client: Client, userId: string, password: string) {
  const row = await client.query<{ ok: boolean }>(
    `SELECT encrypted_password IS NOT NULL AND encrypted_password = crypt($2, encrypted_password) AS ok
       FROM auth.users WHERE id = $1`,
    [userId, password],
  );
  return Boolean(row.rows[0]?.ok);
}

async function draftCode(client: Client, raw: string, ip: string | null) {
  const preview = await previewPartnerCodeLimited(raw, ip, client);
  return preview.state === "valid" ? preview.code : null;
}

/** New confirm token only. Does not send mail and does not touch the partner draft. */
async function rotateVerification(client: Client, userId: string, email: string, v3?: boolean) {
  const token = newToken();
  await client.query(
    `WITH closed AS (
       UPDATE signup_verifications SET used_at = now() WHERE user_id = $1 AND used_at IS NULL
       RETURNING id
     )
     INSERT INTO signup_verifications (user_id, email, token_hash, expires_at)
     SELECT $1, $2, $3, now() + make_interval(hours => $4::int)
      WHERE (SELECT count(*) FROM closed) >= 0`,
    [userId, email, sha256(token), (v3 ?? Boolean(await signupCohort(userId))) ? 1 : VERIFY_HOURS],
  );
  return token;
}

/**
 * Profile, funnel row, partner draft, and the confirm token. One statement.
 * Does not send mail.
 */
async function finishUnconfirmed(client: Client, userId: string, email: string, partnerCode: string | null, v3?: boolean) {
  const token = newToken();
  await client.query(
    `WITH profile AS (
       INSERT INTO profiles (id, display_name, email, locale)
       VALUES ($1, $2, $3, 'zh-TW')
       ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email
       RETURNING id
     ), funnel AS (
       INSERT INTO funnel_events (event_type, user_id, email, detail)
       SELECT 'signup_started', $1::uuid, $3, '{}'::jsonb
        WHERE NOT EXISTS (
          SELECT 1 FROM funnel_events WHERE event_type = 'signup_started' AND user_id = $1::uuid
        )
       RETURNING id
     ), draft AS (
       INSERT INTO signup_drafts (user_id, partner_code) VALUES ($1, $4)
       ON CONFLICT (user_id) DO UPDATE SET partner_code = EXCLUDED.partner_code
       RETURNING user_id
     ), closed AS (
       UPDATE signup_verifications SET used_at = now() WHERE user_id = $1 AND used_at IS NULL
       RETURNING id
     )
     INSERT INTO signup_verifications (user_id, email, token_hash, expires_at)
     SELECT $1, $3, $5, now() + make_interval(hours => $6::int)
      WHERE (SELECT count(*) FROM profile)
          + (SELECT count(*) FROM funnel)
          + (SELECT count(*) FROM draft)
          + (SELECT count(*) FROM closed) >= 0`,
    [userId, email.split("@")[0], email, partnerCode, sha256(token), (v3 ?? Boolean(await signupCohort(userId))) ? 1 : VERIFY_HOURS],
  );
  return token;
}

/** Where a daily limit applies, the confirmation's slot is taken before an account or an address changes.
 * undefined: no limit, no slot needed yet, or a refusal that the send itself reports. The caller releases `holds`. */
async function holdSignupMail(email: string, appMail: boolean, holds: MailHold[]): Promise<MailHold | "limit" | undefined> {
  if (!mailLimited() || (appMail && !(await mailReady()).ok)) return undefined;
  const slot = await holdMail([email], "signup_verification");
  if (typeof slot === "object") holds.push(slot);
  return typeof slot === "object" || slot === "limit" ? slot : undefined;
}

/** What an attempt held and did not hand to a provider goes back to today's count, also when it is refused or throws. */
async function withSignupMail<T>(attempt: (holds: MailHold[]) => Promise<T>): Promise<T> {
  const holds: MailHold[] = [];
  try { return await attempt(holds); } finally { await releaseMail(...holds); }
}

async function supabaseSignUp(email: string, password: string, requestOrigin: string, metadata: SignupConsentMetadata, v3 = false, held?: MailHold) {
  const { url, anon } = supabaseAuth();
  if (!url || !anon) return null;
  const redirectTo = signupConfirmUrl(requestOrigin, v3);
  if (!spendHeldAddress(email, held) && !await mailRecipientAllowed(email, "signup_verification")) return "unavailable";
  const response = await fetch(gotrueEndpoint(url, "/auth/v1/signup", redirectTo), {
    method: "POST",
    headers: { apikey: anon, "Content-Type": "application/json" },
    body: JSON.stringify(signupRequestBody(email, password, metadata)),
  });
  const body = await response.json().catch(() => ({}));
  const parsed = parseSupabaseSignup(response.status, body);
  if (parsed === "duplicate" || parsed === "unavailable") return parsed;
  return parsed;
}

export async function supabaseResend(email: string, requestOrigin: string, send: typeof fetch = fetch, auth = supabaseAuth(), v3 = false, held?: MailHold): Promise<boolean> {
  const { url, anon } = auth;
  if (!url || !anon) return false;
  const redirectTo = signupConfirmUrl(requestOrigin, v3);
  try {
    if (!spendHeldAddress(email, held) && !await mailRecipientAllowed(email, "signup_verification")) return false;
    const response = await send(gotrueEndpoint(url, "/auth/v1/resend", redirectTo), {
      method: "POST",
      headers: { apikey: anon, "Content-Type": "application/json" },
      body: JSON.stringify({ type: "signup", email }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** `proof`: what the browser that confirms kept from the sign-up. The answer is the ticket for a new password, or null.
 * Undefined: the account has another address by now, and nothing is written. */
async function markConfirmed(userId: string, email: string, proof: string | null | undefined) {
  return inTx(async (client) => {
    const ticket = await settlePasswordOn(client, userId, email, proof);
    if (ticket === undefined) return undefined;
    const updated = await client.query(
      `UPDATE auth.users SET email_confirmed_at = now(), updated_at = now()
        WHERE id = $1 AND email_confirmed_at IS NULL AND lower(email) = lower($2) RETURNING ${HOLD_LIMIT}`,
      [userId, email],
    );
    if (updated.rowCount === 1) {
      await recordFunnel("email_confirmed", { userId, email }, client);
      await writeAudit(null, userId, "email_confirmed", { email }, client);
      return ticket;
    }
    const prior = await client.query(
      `SELECT 1 FROM funnel_events WHERE event_type = 'email_confirmed' AND user_id = $1 AND lower(email) = lower($2) LIMIT 1`,
      [userId, email],
    );
    if (!prior.rows[0]) await recordFunnel("email_confirmed", { userId, email }, client);
    return ticket;
  });
}

/** The address is confirmed, and this browser sets the password before it is signed in. */
const passwordFirst = (ticket: string) => ({ ok: false as const, error: "password" as const, ticket });

/** What is wrong with the form, read before the link of the mail is used. */
export function signupPasswordRefusal(input: { password: string; confirm: string; consent: boolean }) {
  if (!input.consent) return "consent" as const;
  const issues = passwordIssues(input.password);
  if (issues.length) return issues.every((issue) => issue === "common") ? "common" as const : "weak" as const;
  return input.password === input.confirm ? null : "mismatch" as const;
}

/** The new password of a confirmed sign-up. The ticket works once and ends with SIGNUP_PASSWORD_MINUTES. */
export async function setSignupPassword(input: { ticket: string; password: string; confirm: string; consent: boolean }, meta: RequestMeta) {
  const refused = signupPasswordRefusal(input);
  if (refused) return { ok: false as const, error: refused };
  const acceptedAt = new Date();
  const owner = (await query<{ id: string; email: string }>(
    `SELECT u.id::text AS id, lower(u.email::text) AS email FROM auth_password_resets r JOIN auth.users u ON u.id = r.user_id WHERE r.token_hash = $1`,
    [sha256(input.ticket.trim())])).rows[0];
  if (!owner || await describeReset(input.ticket.trim()) !== "ready") return { ok: false as const, error: "expired" as const };
  // Whoever sets the password agrees to the terms here; the tick of the sign-up came from another browser.
  await writeConsent(owner.id, "signup", acceptedAt);
  // Null: the confirmation has already noted the address, and the ticket says nothing about another one.
  const reset = await resetPassword(input.ticket.trim(), input.password, input.confirm, null);
  if (!reset.ok) return reset;
  const mark = (await query<{ mark: string }>(`SELECT ${PERSON_MARK} AS mark FROM auth.users WHERE id = $1`, [owner.id])).rows[0]?.mark;
  const signedIn = await verifiedSignup(owner.id, owner.email, meta, mark);
  // The address changed meanwhile: the confirmation was for the one before.
  if (!await signupPasswordOpen(owner.id)) return signedIn;
  await changeUnknown(owner.id);
  return { ok: false as const, error: "expired" as const };
}

/** `mark`: the password that was checked, or the one the account had when it was confirmed (person-lock.ts). */
async function verifiedSignup(userId: string, email: string, meta: RequestMeta, mark?: string) {
  try {
    const challenge = await signInChallenge(userId, email, true, { mark });
    if (challenge) return challenge;
    return { ok: true as const, token: await createSession(userId, true, meta, {}, { mark }) };
  } catch (error) {
    // The account itself is ready; only signing in has to wait.
    if (tryAgain(error)) return { ok: false as const, error: "unavailable" as const };
    throw error;
  }
}

type SignupInput = {
  email: string;
  password: string;
  confirm: string;
  partnerCode: string;
  origin: string;
  meta: RequestMeta;
  consent?: boolean;
  unitQrHandle?: string;
  v3?: boolean;
  entryCheck?: typeof SIGNUP_ENTRY_CHECKED;
};
type SignupResult =
  | { ok: true; status: "verify"; email: string; devToken: string | null; mail?: SignupMailFlag; unitQrBound?: true; proof?: string }
  | { ok: true; status: "firm"; token: string; unitQrBound?: true }
  | SignInStep
  | { ok: false; error: SignupError };

export async function startSignup(input: SignupInput): Promise<SignupResult> {
  return withSignupMail(holds => signUp(input, holds));
}

async function signUp(input: SignupInput, holds: MailHold[]): Promise<SignupResult> {
  if (input.consent !== true) return { ok: false, error: "consent" };
  if (input.entryCheck !== SIGNUP_ENTRY_CHECKED && await brandV3SignupEnabled() !== (input.v3 === true)) return { ok: false, error: "required" };
  if (input.v3 && !await signupSchemaReady()) return { ok: false, error: "required" };
  if (input.unitQrHandle && !await readUnitQrContext(input.unitQrHandle)) return { ok: false, error: "required" };
  const acceptedAt = new Date();
  const metadata = signupConsentMetadata(acceptedAt);
  const email = normalizeEmail(input.email);
  const looked = await inTx(async (client) => {
    await client.query(`SELECT crypt($1, gen_salt('bf'))`, [input.password || "placeholder"]);
    if (!email) return { kind: "email" as const };
    if (input.password !== input.confirm) return { kind: "mismatch" as const };
    if (!passwordAcceptable(input.password)) return { kind: "weak" as const };
    const existing = await findUser(client, email);
    const code = input.v3 ? await draftCode(client, input.partnerCode, input.meta.ip).catch(() => null) : await draftCode(client, input.partnerCode, input.meta.ip);
    if (!existing) return { kind: "new" as const, code };
    const matches = await passwordMatches(client, existing.id, input.password);
    if (input.v3 && !matches && (existing.email_confirmed_at || existing.has_firm)) return { kind: "weak" as const };
    return { kind: "existing" as const, existing, matches, code };
  });
  if (looked.kind === "email" || !email) return { ok: false, error: "email" };
  if (looked.kind === "mismatch") return { ok: false, error: "mismatch" };
  if (looked.kind === "weak") return { ok: false, error: "weak" };

  if (looked.kind === "existing") {
    const { existing, matches, code } = looked;
    if (existing.has_firm || existing.email_confirmed_at) {
      if (existing.email_confirmed_at && matches && !existing.has_firm && !await signupPasswordOpen(existing.id)) {
        await inTx(async (client) => {
          await guardSignupUser(client, existing.id, input.v3 === true, true);
          if (input.unitQrHandle && !await bindUnitQrOn(client, input.unitQrHandle, existing.id)) throw new UnitQrContextUnavailableError();
          return client.query(
            `INSERT INTO signup_drafts (user_id, partner_code) VALUES ($1, $2)
             ON CONFLICT (user_id) DO UPDATE SET partner_code = EXCLUDED.partner_code`,
            [existing.id, code],
          );
        });
        await writeConsent(existing.id, "signup", acceptedAt);
        const result = await verifiedSignup(existing.id, email, input.meta, markOf(existing.encrypted_password));
        if (!result.ok) return result;
        return { ...result, status: "firm", ...(input.unitQrHandle ? { unitQrBound: true as const } : {}) };
      }
      return { ok: false, error: "duplicate" };
    }
    if (!matches) return unfinishedSignup(existing.id, email, input, holds);
    // Leave auth.users alone. An admin password update clears confirmation_token and
    // confirmation_sent_at, which expires the link already in the inbox, and this path does not send a new email.
    const token = await inTx(async (client) => {
      await guardSignupUser(client, existing.id, input.v3 === true, true);
      if (input.unitQrHandle && !await bindUnitQrOn(client, input.unitQrHandle, existing.id)) return null;
      return finishUnconfirmed(client, existing.id, email, code, input.v3 === true);
    });
    if (token === null) return { ok: false, error: "required" };
    await writeConsent(existing.id, "signup", acceptedAt);
    return { ok: true, status: "verify", email, devToken: signupLinksExposed() ? token : null, proof: await signupProof(existing.id), ...(input.unitQrHandle ? { unitQrBound: true as const } : {}) };
  }

  const auth = supabaseAuth();
  const appMail = Boolean(auth.url) && signupMailVia() !== "supabase";
  // A test environment that will not send the confirmation creates no account. The next page says that nothing was sent.
  if (testMailWithheld(email, "signup_verification")) return { ok: true, status: "verify", email, devToken: null, mail: "failed" };
  let remote: { id: string; confirmed: boolean } | null = null;
  let hashedToken: string | null = null;
  let mail: SignupMailFlag | undefined;
  let held: MailHold | undefined;
  if (!auth.url) {
    remote = null;
  } else if (!appMail) {
    if (input.v3) {
      const slot = await holdSignupMail(email, false, holds);
      if (slot === "limit") return { ok: false, error: "mail_limit" };
      held = slot;
    }
    const legacy = input.v3 ? await supabaseSignUp(email, input.password, input.origin, metadata, true, held) : await supabaseSignUp(email, input.password, input.origin, metadata);
    if (legacy === "duplicate") return { ok: false, error: "duplicate" };
    if (legacy === "unavailable") return { ok: false, error: "required" };
    remote = legacy;
  } else {
    // Refuse before generate_link so a brake does not create a user or burn a confirmation token.
    const gate = await gateSignupMail(null, email, input.meta.ip);
    if (gate !== "ok") {
      return { ok: true, status: "verify", email, devToken: null, mail: gate === "wait" ? "wait" : "failed" };
    }
    if (input.v3) {
      const slot = await holdSignupMail(email, true, holds);
      if (slot === "limit") return { ok: false, error: "mail_limit" };
      held = slot;
    }
    const issued = await createSignupLink({
      email,
      password: input.password,
      data: metadata,
      origin: input.origin,
      v3: input.v3,
    });
    if (!issued.ok) {
      if (issued.error === "duplicate") return { ok: false, error: "duplicate" };
      if (issued.error === "weak") return { ok: false, error: "weak" };
      return { ok: false, error: "required" };
    }
    remote = { id: issued.userId, confirmed: issued.confirmed };
    hashedToken = issued.hashedToken;
  }
  let userId = remote?.id ?? "";
  const confirmed = remote?.confirmed ?? false;
  const saved = await inTx(async (client) => {
    if (!remote) {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO auth.users (id, email, encrypted_password, raw_user_meta_data, role, aud)
         VALUES (gen_random_uuid(), $1, crypt($2, gen_salt('bf')), $3::jsonb, 'authenticated', 'authenticated')
         RETURNING id::text`,
        [email, input.password, JSON.stringify(metadata)],
      );
      userId = inserted.rows[0].id;
    }
    await guardSignupUser(client, userId, input.v3 === true, true);
    if (input.unitQrHandle && !await bindUnitQrOn(client, input.unitQrHandle, userId)) throw new UnitQrContextUnavailableError();
    return finishUnconfirmed(client, userId, email, looked.code, input.v3 === true);
  }).catch((error: unknown) => {
    if (error instanceof UnitQrContextUnavailableError) return "qr-unavailable" as const;
    const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : "";
    if (code === "23505") return "duplicate" as const;
    throw error;
  });
  if (saved === "qr-unavailable") return { ok: false, error: "required" };
  if (saved === "duplicate") return { ok: false, error: "duplicate" };
  if (!userId) return { ok: false, error: "required" };
  await writeConsent(userId, "signup", acceptedAt);
  if (confirmed) {
    // The provider confirmed the address without a mail. The mailbox is asked here: this mail sets the password.
    const asked = await requestPasswordReset(email, input.origin, { ip: input.meta.ip });
    return { ok: true, status: "verify", email, devToken: null, ...("limited" in asked ? { mail: "wait" as const } : {}), ...(input.unitQrHandle ? { unitQrBound: true as const } : {}) };
  }
  if (hashedToken) {
    const delivered = await deliverSignupMail(email, hashedToken, input.origin, userId, input.v3, held);
    if (!delivered) mail = "failed";
  }
  return { ok: true, status: "verify", email, devToken: signupLinksExposed() ? saved : null, proof: await signupProof(userId), ...(mail ? { mail } : {}), ...(input.unitQrHandle ? { unitQrBound: true as const } : {}) };
}

/**
 * The address has a sign-up that nobody confirmed, begun with another password. The answer is the page of a new address,
 * and the mail goes out again, within the same limits: whoever opens it sets the password. Nothing of the account changes.
 */
async function unfinishedSignup(userId: string, email: string, input: SignupInput, holds: MailHold[]): Promise<SignupResult> {
  // A value like the one of a new address, which fits no account.
  const verify = { ok: true as const, status: "verify" as const, email, devToken: null, proof: newToken() };
  if (testMailWithheld(email, "signup_verification")) return { ...verify, mail: "failed" };
  if (supabaseAuth().url) {
    // The day's limit comes first, as for a new address.
    const slot = input.v3 ? await holdSignupMail(email, signupMailVia() !== "supabase", holds) : undefined;
    if (slot === "limit") return { ok: false, error: "mail_limit" };
    // A mail to this address has just gone out. That is said by a resend only, never here.
    if (await signupMailWaits(userId)) return verify;
    if (slot) return { ...verify, ...await resendSignup(email, input.origin, input.meta.ip, slot) };
  }
  return { ...verify, ...await resendSignup(email, input.origin, input.meta.ip) };
}

export async function resendSignup(emailRaw: string, origin: string, ip?: string | null, held?: MailHold): Promise<{ devToken: string | null; mail?: SignupMailFlag }> {
  const email = normalizeEmail(emailRaw);
  if (!email) return { devToken: null as string | null };
  const existing = await inTx((client) => findUser(client, email));
  if (!existing || existing.has_firm) return { devToken: null as string | null };
  if (existing.email_confirmed_at) {
    // Confirmed at the mail provider, but not finished here: no other confirmation can be sent, so the mail sets the password.
    if (await signupPasswordOpen(existing.id)) await requestPasswordReset(email, origin, { ip });
    return { devToken: null as string | null };
  }
  const userId = existing.id;
  const v3 = Boolean(await signupCohort(userId));
  const auth = supabaseAuth();
  const appMail = Boolean(auth.url) && signupMailVia() !== "supabase";
  if (appMail) {
    // generate_link rotates the confirmation token. Do that only when a send is allowed.
    const gate = await gateSignupMail(userId, email, ip);
    if (gate !== "ok") return { devToken: null as string | null, mail: (gate === "wait" ? "wait" : "failed") as SignupMailFlag };
    const issued = await createSignupLink({ email, origin, v3 });
    if (!issued.ok) {
      console.warn(`signup mail failed ${issued.error}`);
      return { devToken: null as string | null, mail: "failed" as const };
    }
    const token = await inTx((client) => rotateVerification(client, userId, email, v3));
    const delivered = await deliverSignupMail(email, issued.hashedToken, origin, userId, v3, held);
    return { devToken: signupLinksExposed() ? token : null, ...(delivered ? {} : { mail: "failed" as const }) };
  }
  // A rejected or ambiguous remote request must not invalidate the local token.
  // The provider controls its own token and may already have rotated it on a timeout.
  if (auth.url && !(await supabaseResend(email, origin, fetch, auth, v3, held))) {
    return { devToken: null as string | null, mail: "failed" as const };
  }
  const token = await inTx((client) => rotateVerification(client, userId, email, v3));
  return { devToken: signupLinksExposed() ? token : null };
}

/** An unauthenticated resend response must not reveal account or provider state. */
export async function signupResendAcknowledgement(
  email: string, origin: string, ip: string | null | undefined,
  perform: typeof resendSignup = resendSignup,
) {
  try { await perform(email, origin, ip); } catch { /* Uniform response; no provider details. */ }
  return `/signup/verify?${new URLSearchParams({ email, ack: "1" }).toString()}`;
}

type ChangeSignupInput = {
  currentEmail: string;
  password: string;
  nextEmail: string;
  origin: string;
  ip?: string | null;
};

export async function changeSignupEmail(input: ChangeSignupInput) {
  return withSignupMail(holds => changeEmail(input, holds));
}

async function changeEmail(input: ChangeSignupInput, holds: MailHold[]) {
  const current = normalizeEmail(input.currentEmail);
  const next = normalizeEmail(input.nextEmail);
  if (!current || !next) return { ok: false as const, error: "email" as const };
  // Read from settings alone, before any account is looked up: a test environment that will not mail the new address
  // keeps the old one.
  if (testMailWithheld(next, "signup_verification")) return { ok: false as const, error: "recipient" as const };
  const checked = await inTx(async (client) => {
    await client.query(`SELECT crypt($1, gen_salt('bf'))`, [input.password || "placeholder"]);
    const existing = await findUser(client, current);
    if (!existing || existing.email_confirmed_at || existing.has_firm) return { ok: false as const, error: "duplicate" as const };
    if (!(await passwordMatches(client, existing.id, input.password))) return { ok: false as const, error: "duplicate" as const };
    const taken = await findUser(client, next);
    if (taken && taken.id !== existing.id) return { ok: false as const, error: "duplicate" as const };
    return { ok: true as const, id: existing.id };
  });
  if (!checked.ok) {
    const reconciled = await inTx(client => findUser(client, next));
    if (reconciled && await signupCohort(reconciled.id)) return changeSignupEmailV3Core(input, holds);
    return checked;
  }
  if (await signupCohort(checked.id)) return changeSignupEmailV3Core(input, holds);
  const { url, service } = supabaseAuth();
  const appMail = Boolean(url) && signupMailVia() !== "supabase";
  if (appMail && !service) return { ok: false as const, error: "required" as const };
  if (appMail) {
    const gate = await gateSignupMail(checked.id, next, input.ip);
    if (gate !== "ok") {
      return { ok: true as const, email: current, devToken: null, mail: (gate === "wait" ? "wait" : "failed") as SignupMailFlag };
    }
  }
  const held = url ? await holdSignupMail(next, appMail, holds) : undefined;
  if (held === "limit") return { ok: false as const, error: "mail_limit" as const };
  if (url && service) {
    await dropResets(checked.id);
    const response = await fetch(`${url}/auth/v1/admin/users/${checked.id}`, {
      method: "PUT",
      headers: { apikey: service, Authorization: `Bearer ${service}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: next, email_confirm: false }),
    }).catch(async (error: unknown) => { await changeUnknown(checked.id); throw error; });
    if (!response.ok) await changeUnknown(checked.id);
    if (!response.ok) return { ok: false as const, error: "required" as const };
    // The confirmation of the address before may have come through meanwhile. It says nothing about the new one.
    const confirmed = await inTx(async (client) => {
      const moved = await findUser(client, next);
      if (moved?.id !== checked.id || !moved.email_confirmed_at) return false;
      await closeMovedOn(client, checked.id);
      await client.query("UPDATE profiles SET email = $2 WHERE id = $1", [checked.id, next]);
      return true;
    });
    if (confirmed) return { ok: false as const, error: "required" as const };
  }
  let hashedToken: string | null = null;
  if (appMail) {
    const issued = await createSignupLink({ email: next, origin: input.origin });
    if (!issued.ok) {
      console.warn(`signup mail failed ${issued.error}`);
      await query(`UPDATE profiles SET email = $2 WHERE id = $1`, [checked.id, next]);
      return { ok: true as const, email: next, devToken: null, mail: "failed" as const };
    }
    hashedToken = issued.hashedToken;
  }
  const token = await inTx(async (client) => {
    if (!url || !service) {
      await client.query(`UPDATE auth.users SET email = $2, email_confirmed_at = NULL, updated_at = now() WHERE id = $1 RETURNING ${HOLD_LIMIT}`, [checked.id, next]);
    }
    await client.query(`UPDATE profiles SET email = $2 WHERE id = $1`, [checked.id, next]);
    return rotateVerification(client, checked.id, next, false);
  });
  if (appMail && hashedToken) {
    const delivered = await deliverSignupMail(next, hashedToken, input.origin, checked.id, false, held);
    return {
      ok: true as const,
      email: next,
      devToken: signupLinksExposed() ? token : null,
      ...(delivered ? {} : { mail: "failed" as const }),
    };
  }
  if (url && !(await supabaseResend(next, input.origin, fetch, supabaseAuth(), false, held))) {
    return { ok: true as const, email: next, devToken: null, mail: "failed" as const };
  }
  return { ok: true as const, email: next, devToken: signupLinksExposed() ? token : null };
}


async function changeSignupEmailV3Core(input: ChangeSignupInput, holds: MailHold[]) {
  const current = normalizeEmail(input.currentEmail), next = normalizeEmail(input.nextEmail);
  if (!current || !next) return { ok: false as const, error: "email" as const };
  return inTx(async client => {
    // Reconcile a previous remote-success/local-failure by checking the target identity too.
    const candidate = await findUser(client, current) ?? await findUser(client, next);
    if (!candidate) return { ok: false as const, error: "duplicate" as const };
    await lockSignupUser(client, candidate.id);
    const existing = await findUser(client, current) ?? await findUser(client, next);
    if (!existing || existing.id !== candidate.id || existing.email_confirmed_at || existing.has_firm
      || !await passwordMatches(client, existing.id, input.password)) return { ok: false as const, error: "duplicate" as const };
    const taken = await findUser(client, next);
    if (taken && taken.id !== existing.id) return { ok: false as const, error: "duplicate" as const };
    const {url,service} = supabaseAuth();
    const appMail = Boolean(url) && signupMailVia() !== "supabase";
    if (url && !service) return { ok: false as const, error: "required" as const };
    if (appMail) {
      const gate = await gateSignupMail(existing.id,next,input.ip);
      if(gate!=="ok") return {ok:true as const,email:current,devToken:null,mail: gate==="wait" ? "wait" as const : "failed" as const};
    }
    const held = url ? await holdSignupMail(next,appMail,holds) : undefined;
    if (held === "limit") return {ok:false as const,error:"mail_limit" as const};
    let actual = current;
    if(url) {
      // Read provider identity before retry, never infer remote success from the posted email.
      let remote;
      try {
        const response=await fetch(`${url}/auth/v1/admin/users/${existing.id}`,{headers:{apikey:service,Authorization:`Bearer ${service}`}});
        if(!response.ok) return {ok:false as const,error:"required" as const};
        remote=await response.json() as {id?:string;email?:string;email_confirmed_at?:string};
      } catch {return {ok:false as const,error:"required" as const};}
      if(remote.id!==existing.id || remote.email_confirmed_at || ![current,next].includes(normalizeEmail(remote.email || "") || "")) return {ok:false as const,error:"required" as const};
      actual=normalizeEmail(remote.email || "")!;
      if(actual!==next) {
        await dropResets(existing.id);
        try {
          const response=await fetch(`${url}/auth/v1/admin/users/${existing.id}`,{method:"PUT",headers:{apikey:service,Authorization:`Bearer ${service}`,"Content-Type":"application/json"},body:JSON.stringify({email:next,email_confirm:false})});
          // On an unknown outcome invalidate local links; no automatic mail retry.
          if(!response.ok) {await changeUnknown(existing.id);return {ok:false as const,error:"required" as const};}
        } catch {
          // On its own connection, so before this transaction holds a row that a confirmation may be waiting for.
          await changeUnknown(existing.id);
          await client.query("UPDATE signup_verifications SET used_at=now() WHERE user_id=$1 AND used_at IS NULL",[existing.id]);
          return {ok:true as const,email:current,devToken:null,mail:"failed" as const};
        }
      }
    } else {
      await client.query(`UPDATE auth.users SET email=$2,updated_at=now() WHERE id=$1 AND email_confirmed_at IS NULL RETURNING ${HOLD_LIMIT}`,[existing.id,next]);
    }
    await client.query("UPDATE profiles SET email=$2 WHERE id=$1",[existing.id,next]);
    await client.query("UPDATE signup_verifications SET used_at=now() WHERE user_id=$1 AND used_at IS NULL",[existing.id]);
    // Provider confirmation can race the network request. Refuse local rotation if it won.
    const latest=await findUser(client,next);
    if(latest?.id===existing.id && latest.email_confirmed_at) await closeMovedOn(client,existing.id);
    if(!latest || latest.id!==existing.id || latest.email_confirmed_at || latest.has_firm) return {ok:false as const,error:"required" as const};
    let hashedToken:string|null=null;
    if(appMail) {
      try {
        const issued=await createSignupLink({email:next,origin:input.origin,v3:true});
        if(!issued.ok) return {ok:true as const,email:next,devToken:null,mail:"failed" as const};
        hashedToken=issued.hashedToken;
      } catch {return {ok:true as const,email:next,devToken:null,mail:"failed" as const};}
    }
    const token=await rotateVerification(client,existing.id,next,true);
    if(hashedToken) {
      const delivered=await deliverSignupMail(next,hashedToken,input.origin,existing.id,true,held).catch(()=>false);
      return {ok:true as const,email:next,devToken:signupLinksExposed()?token:null,...(delivered?{}:{mail:"failed" as const})};
    }
    if(url && !await supabaseResend(next,input.origin,fetch,supabaseAuth(),true,held)) return {ok:true as const,email:next,devToken:null,mail:"failed" as const};
    return {ok:true as const,email:next,devToken:signupLinksExposed()?token:null};
  });
}

/** `proof`: what this browser kept from the sign-up (signup-proof.ts). Without it the confirmation asks for a new password. */
export async function confirmSignupToken(token: string, meta: RequestMeta, proof?: string | null) {
  const raw=token.trim();
  if(!raw) return {ok:false as const,error:"expired" as const};
  const hit=await inTx(async client=>{
    const candidate=await client.query<{user_id:string}>("SELECT user_id::text FROM signup_verifications WHERE token_hash=$1",[sha256(raw)]);
    if(!candidate.rows[0]) return null;
    await lockSignupUser(client,candidate.rows[0].user_id);
    const used=await client.query<{user_id:string;email:string}>(`UPDATE signup_verifications SET used_at=now()
      WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now()
      AND EXISTS(SELECT 1 FROM auth.users u WHERE u.id=signup_verifications.user_id AND lower(u.email)=lower(signup_verifications.email))
      RETURNING user_id::text,email`,[sha256(raw)]);
    const row=used.rows[0]; if(!row)return null;
    const ticket=await settlePasswordOn(client,row.user_id,row.email,proof);
    const mark=(await client.query<{mark:string}>(`UPDATE auth.users SET email_confirmed_at=coalesce(email_confirmed_at,now()),updated_at=now() WHERE id=$1 RETURNING ${PERSON_MARK} AS mark,${HOLD_LIMIT}`,[row.user_id])).rows[0]?.mark;
    await recordFunnel("email_confirmed",{userId:row.user_id,email:row.email},client);
    await writeAudit(null,row.user_id,"email_confirmed",{email:row.email},client);
    return {...row,mark,ticket};
  });
  if(!hit)return {ok:false as const,error:"expired" as const};
  if(hit.ticket) return passwordFirst(hit.ticket);
  return verifiedSignup(hit.user_id, hit.email, meta, hit.mark);
}

/** Record a confirm JWT so a second presentation is rejected. The raw token is not stored. */
export async function claimGotrueConfirmToken(accessToken: string) {
  // A JWT cannot still be valid after GOTRUE_JWT_EXPIRY_SECONDS. Drop replay
  // rows older than twice that, so a late clock skew cannot revive one.
  await query(
    `DELETE FROM gotrue_confirm_uses
      WHERE used_at < now() - make_interval(secs => $1)`,
    [GOTRUE_JWT_EXPIRY_SECONDS * 2],
  );
  const row = await query<{ token_hash: string }>(
    `INSERT INTO gotrue_confirm_uses (token_hash) VALUES ($1)
     ON CONFLICT (token_hash) DO NOTHING
     RETURNING token_hash`,
    [sha256(accessToken)],
  );
  return Boolean(row.rows[0]);
}

export async function releaseGotrueConfirmToken(accessToken: string) {
  await query(`DELETE FROM gotrue_confirm_uses WHERE token_hash = $1`, [sha256(accessToken)]);
}

/** Only a company sign-up ends in the two steps below, and its account always has a password. An account without one
 * (made by a lease, or joined with LINE) is not opened by a mail of the provider. */
export async function confirmSupabaseAccessToken(accessToken: string, meta: RequestMeta, proof?: string | null) {
  const raw = accessToken.trim();
  // GoTrue GET /auth/v1/user does not consume the JWT. Lifetime is checked
  // here against jwt_expiry (3600s). Reuse is rejected by gotrue_confirm_uses.
  if (gotrueAccessTokenLifetime(raw) !== "ok") return { ok: false as const, error: "expired" as const };
  const { url, anon } = supabaseAuth();
  if (!url || !anon) return { ok: false as const, error: "expired" as const };
  const claimed = await claimGotrueConfirmToken(raw);
  if (!claimed) return { ok: false as const, error: "expired" as const };
  let response: Response;
  try {
    response = await fetch(`${url}/auth/v1/user`, {
      headers: { apikey: anon, Authorization: `Bearer ${raw}` },
    });
  } catch {
    await releaseGotrueConfirmToken(raw);
    return { ok: false as const, error: "expired" as const };
  }
  if (!response.ok) return { ok: false as const, error: "expired" as const };
  const body = (await response.json()) as { id?: string; email?: string; email_confirmed_at?: string | null };
  if (!body.id || !body.email_confirmed_at) return { ok: false as const, error: "expired" as const };
  const email = normalizeEmail(body.email || "") || body.email || "";
  const current = await query<{ mark: string }>(`SELECT ${PERSON_MARK} AS mark FROM auth.users WHERE id=$1 AND lower(email)=lower($2) AND email_confirmed_at IS NOT NULL AND ${HAS_PASSWORD}`, [body.id,email]);
  if (!current.rows[0]) return {ok:false as const,error:"expired" as const};
  const ticket = await markConfirmed(body.id, email, proof);
  if (ticket === undefined) return { ok: false as const, error: "expired" as const };
  if (ticket) return passwordFirst(ticket);
  return verifiedSignup(body.id, email, meta, current.rows[0].mark);
}

export async function confirmSupabaseTokenHash(tokenHash: string, type: "signup" | "email", meta: RequestMeta, proof?: string | null) {
  const { url, anon } = supabaseAuth();
  const hash = tokenHash.trim();
  if (!url || !anon || !hash) return { ok: false as const, error: "expired" as const };
  // The provider would take the token of a reset mail as "email" too. It is for the reset only, and stays usable there.
  // The mails of a sign-up carry the account's confirmation_token.
  if ((await query("SELECT 1 FROM auth.users WHERE recovery_token = $1", [hash])).rows[0]) return { ok: false as const, error: "expired" as const };
  const response = await fetch(`${url}/auth/v1/verify`, {
    method: "POST",
    headers: { apikey: anon, "Content-Type": "application/json" },
    body: JSON.stringify(gotrueVerifyBody(type, hash)),
  });
  if (!response.ok) return { ok: false as const, error: "expired" as const };
  const user = parseGotrueUserId(await response.json().catch(() => ({})));
  if (!user) return { ok: false as const, error: "expired" as const };
  const email = normalizeEmail(user.email) || user.email;
  const current = await query<{ mark: string }>(`SELECT ${PERSON_MARK} AS mark FROM auth.users WHERE id=$1 AND lower(email)=lower($2) AND email_confirmed_at IS NOT NULL AND ${HAS_PASSWORD}`, [user.id,email]);
  if (!current.rows[0]) return {ok:false as const,error:"expired" as const};
  const ticket = await markConfirmed(user.id, email, proof);
  if (ticket === undefined) return { ok: false as const, error: "expired" as const };
  if (ticket) return passwordFirst(ticket);
  return verifiedSignup(user.id, email, meta, current.rows[0].mark);
}

export async function readSignupIdentity() {
  const jar = await cookies();
  const token = jar.get(cookieName(SESSION_COOKIE))?.value;
  if (!token) return null;
  const row = await query<{
    user_id: string;
    email: string;
    name: string | null;
    confirmed: Date | null;
    org_id: string | null;
    partner_code: string | null;
  }>(
    `SELECT u.id::text AS user_id, lower(u.email) AS email, p.display_name AS name, u.email_confirmed_at AS confirmed,
            (SELECT m.org_id::text FROM org_members m
               JOIN organizations o ON o.id = m.org_id
              WHERE m.user_id = u.id AND m.status = 'active' AND o.environment = 'live'
              ORDER BY m.created_at LIMIT 1) AS org_id,
            d.partner_code
       FROM auth_sessions s
       JOIN auth.users u ON u.id = s.user_id
       LEFT JOIN profiles p ON p.id = u.id
       LEFT JOIN signup_drafts d ON d.user_id = u.id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
    [sha256(token)],
  );
  return row.rows[0] ?? null;
}

export async function createFirm(input: {
  userId: string;
  email: string;
  kind: string;
  name: string;
  contactName: string;
  phone: string;
  partnerCode: string;
  country?: string;
  phoneCountry?: string;
  consent?: boolean;
  consentRepo?: ConsentRepository;
  partnerConsent?: boolean;
  partnerAuthority?: boolean;
  /** Checksum of the privacy text the form showed. Without it nothing is accepted. */
  partnerShown?: unknown;
  partnerLocale?: string;
  partnerMeta?: PartnerRequestMeta;
  partnerRuntime?: PartnerRuntime;
  v3?: boolean;
  entryCheck?: typeof SIGNUP_ENTRY_CHECKED;
  ip?: string | null;
}) {
  if (input.entryCheck !== SIGNUP_ENTRY_CHECKED && await brandV3SignupEnabled() !== (input.v3 === true)) return { ok: false as const, error: "required" as const };
  if (input.v3 && input.kind !== "firm") return { ok: false as const, error: "required" as const };
  const contactName = input.contactName.trim();
  if (contactName.length > 200) return { ok: false as const, error: "contactName" as const };
  const gate = await passConsentGate(input.userId, "reconsent", input.consent === true, input.consentRepo);
  if (!gate.ok) return { ok: false as const, error: "consent" as const };
  if (!input.v3 && input.entryCheck !== SIGNUP_ENTRY_CHECKED && await signupCohort(input.userId)) return { ok: false as const, error: "required" as const };
  const partnerDocuments = await signupPartnerDocuments(
    input.partnerLocale ?? countryByCode(input.country).locale, input.partnerRuntime,
  );
  if (partnerDocuments === null || (partnerDocuments.length
      && (input.partnerConsent !== true || input.partnerAuthority !== true))) {
    return { ok: false as const, error: "consent" as const };
  }
  const refused = partnerDocuments.length ? refuseOtherPartnerText(input.partnerShown, partnerDocuments) : null;
  if (refused) return { ok: false as const, error: "consent" as const, refused };
  const kind = input.kind === "firm" || input.kind === "self" ? input.kind : null;
  if (!kind || !contactName) return { ok: false as const, error: "required" as const };
  const firmName = firmDisplayName(kind, input.name, input.email);
  if (!firmName) return { ok: false as const, error: "required" as const };
  const code = normalizePartnerCode(input.partnerCode);
  const usableCode = code || null;
  const profile = countryByCode(input.country);
  const callingCode = input.phoneCountry?.trim() || profile.callingCode;

  const created = await withClient(async (client) => {
    await client.query("BEGIN");
    // Both a new firm and an idempotent retry finish at the shared commit below.
    const createOrReadFirm = async () => {
      const existingOrg = await guardSignupUser(client, input.userId, input.v3 === true);
      if (existingOrg) {
        const prior = await client.query<{name: string; sandbox_id: string}>(`SELECT o.name,s.id::text AS sandbox_id FROM organizations o
          LEFT JOIN organizations s ON s.live_org_id=o.id AND s.environment='sandbox' WHERE o.id=$1`, [existingOrg]);
        return { orgId: existingOrg, sandboxId: prior.rows[0]?.sandbox_id, firmName: prior.rows[0]?.name ?? "", dupName: false, redeemed: null, requestedCode: null };
      }
      const identity = await client.query("SELECT email FROM auth.users WHERE id=$1 AND email_confirmed_at IS NOT NULL", [input.userId]);
      if (input.v3 && (!identity.rows[0] || identity.rows[0].email.toLowerCase() !== input.email.toLowerCase())) throw new Error("confirmed identity required");
      await dropOpenPasswordOn(client, input.userId);
      const preview = input.v3 ? await previewPartnerCodeLimited(input.partnerCode, input.ip ?? null, client).catch(() => ({state: "invalid" as const})) : null;
      const finalCode = input.v3 ? preview?.state === "valid" ? preview.code : null : usableCode;
      const dup = await client.query(
        `SELECT 1 FROM organizations WHERE environment = 'live' AND lower(btrim(name)) = lower(btrim($1)) LIMIT 1`,
        [firmName],
      );
      const jurisdiction = await client.query<{ id: string }>(`SELECT id::text FROM jurisdictions WHERE code = $1`, [profile.jurisdiction]);
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO organizations (
           name, country_code, jurisdiction_id, default_currency, default_locale, timezone,
           is_rental_mgmt_business, plan_tier, settings, created_by,
           firm_kind, contact_name, contact_phone, contact_email, dup_name_flag, signup_source
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, 'free', $8::jsonb, $9,
           $10, $11, $12, $13, $14, $15
         ) RETURNING id::text`,
        [
          firmName,
          profile.code,
          jurisdiction.rows[0]?.id ?? null,
          profile.currency,
          profile.locale,
          profile.timezone,
          kind === "firm",
          JSON.stringify({ plan: { tier: "free", trialUntil: null }, ...(input.v3 ? {} : { signup: { source: "v2" } }), country: profile.code }),
          input.userId,
          kind,
          contactName,
          normalizePhone(input.phone, callingCode) ?? (input.phone.trim() || null),
          input.email,
          Boolean(dup.rows[0]),
          input.v3 ? null : "v2",
        ],
      );
      const orgId = inserted.rows[0].id;
      if (input.v3) await client.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=$1`, [orgId]);
      await client.query(
        `INSERT INTO org_members (org_id, user_id, role, is_billing_owner, status)
         VALUES ($1, $2, 'admin', true, 'active')`,
        [orgId, input.userId],
      );
      await client.query(`UPDATE profiles SET display_name = $2, email = $3 WHERE id = $1`, [input.userId, contactName, input.email]);
      await insertSignupPartnerConsentOn(client, orgId, input.userId, partnerDocuments, input.partnerMeta ?? { ip: null, ua: null });
      let redeemed = null as Awaited<ReturnType<typeof redeemPartnerCode>>;
      if (finalCode) redeemed = await redeemPartnerCode(client, { orgId, code: finalCode, where: "signup" });
      await client.query(`DELETE FROM signup_drafts WHERE user_id = $1`, [input.userId]);
      const sandboxId = await seedSandboxForNewFirm(client, orgId, input.userId);
      await writeAudit(orgId, input.userId, "firm_created", {
        kind,
        name: firmName,
        dupName: Boolean(dup.rows[0]),
        code: redeemed && !redeemed.already ? redeemed.code : null,
      }, client);
      if (redeemed && !redeemed.already) {
        await writeAudit(orgId, input.userId, "code_redeemed", { code: redeemed.code, where: "signup" }, client);
      }
      await recordFunnel("firm_created", {
        userId: input.userId,
        orgId,
        email: input.email,
        detail: { kind, dupName: Boolean(dup.rows[0]) },
      }, client);
      if (input.v3) {
        await client.query("INSERT INTO app.b005_firm_admissions(org_id,signup_user_id) VALUES($1,$2)", [orgId,input.userId]);
        await client.query(`INSERT INTO app.b005_firm_admission_events(org_id,request_id,from_status,to_status,executor,reason,authorization_ref)
          VALUES($1,gen_random_uuid(),NULL,'pending',session_user,'company signup','MGT-159/PR-099')`, [orgId]);
        await client.query("UPDATE app.b005_signup_cohorts SET live_org_id=$2 WHERE user_id=$1", [input.userId,orgId]);
        await client.query("UPDATE organizations SET signup_admission_state='pending' WHERE id=$1", [orgId]);
      }
      return { orgId, sandboxId, firmName, dupName: Boolean(dup.rows[0]), redeemed, requestedCode: input.partnerCode.trim() || null };
    };
    try {
      const result = await createOrReadFirm();
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });

  const codeApplied = Boolean(created.redeemed && !created.redeemed.already);
  return {
    ok: true as const,
    orgId: created.orgId,
    sandboxId: created.sandboxId,
    name: created.firmName,
    dupName: created.dupName,
    codeApplied,
    codeIgnored: Boolean(created.requestedCode) && !codeApplied,
  };
}
