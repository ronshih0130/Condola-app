import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { Client } from "pg";
import { normalizeEmail, type RequestMeta } from "../auth";
import { mintedLoginEmail, portalShownEmail, lockPortalContact } from "../portal-invite";
import { clearSecondStep, secondStepCounted } from "../second-step-limit";
import { verifyTotp } from "../totp";
import { HOLD_LIMIT } from "../person-lock";
import { MAIL_RECIPIENT_REFUSED, sendMail, SERVICE_EMAIL, type MailMessage } from "../mail";
import { escapeHtml } from "../mail-copy";
import { shownTerms } from "../shown-terms";
import { joinCompanyOn, inviteJoinBranchOn, lineInviteJoinOn, mintedWizardJoinOn, contactRoleSql, hereAlreadyOn, ownerCannotJoinOn, staffAccountOn, waitsForAnotherInvitationOn, type JoinAccount } from "./invite-join";
import { flowOn, inviteOn, lineTransaction, lockLineAccountOn, finishInviteLinkOn, inviteJoinPlaceOn, invitedPlaceAllowedOn, restoreSubjectOn, verifyFlowOn, type AuthInput, type BrowserProof, type LineFlow } from "./login-link";
import { LineError, lineHash, rejectLine } from "./login-token";
import type { SecretResolver } from "./webhook";

export const emailCodeCopy = {
 sendTitle: "這個 Email 已經有租多啦帳號", send: "寄送驗證碼", notMine: "這不是我的 Email",
 codeTitle: "請輸入 Email 驗證碼", codeLabel: "6 位數驗證碼", spam: "沒收到？請檢查垃圾郵件。",
 resend: "重新寄送驗證碼", confirm: "確認並加入", totpLabel: "驗證器上的 6 位數驗證碼",
 totpHelp: "請開啟你設定的驗證器 App 查看。這組驗證碼不會寄給你。",
 code_wrong: "驗證碼不正確，請再試一次。", code_expired: "驗證碼已過期，請重新寄送。",
 code_locked: "錯誤次數過多，這組驗證碼已失效。請重新寄送驗證碼。",
 send_locked: "寄送次數過多，請 1 小時後再試。",
 expiredTitle: "操作時間已過，請重新開始", restart: "重新開始", subject: "你的租多啦驗證碼",
};
export function maskedJoinEmail(email: string) {
 const [local, domain] = email.trim().split("@");
 return `${local.slice(0, 1)}•••${local.length > 1 ? local.slice(-1) : ""}@${domain}`;
}
export function joinCodeMessage(to: string, code: string, company: string): MailMessage {
 const text = `你的驗證碼是 ${code}，10 分鐘內有效。有人正在用 LINE 加入${company}，並連到你的租多啦帳號。如果不是你本人，請忽略這封信，你的帳號不會有任何變更。`;
 return { to, subject: emailCodeCopy.subject, text, html: `<p>${escapeHtml(text)}</p>`, replyTo: SERVICE_EMAIL };
}
type Binding = { id: string; flow_id: string; user_id: string; subject_hash: string; invitation_id: string; org_id: string; email_hash: string };
export function joinCodeHash(binding: Binding, code: string, secret = process.env.ESIGN_EMAIL_SECRET ?? "") {
 if (Buffer.byteLength(secret) < 32) rejectLine(503, "line_unavailable");
 return createHmac("sha256", secret).update(JSON.stringify(["condola-plt59-email-v1", binding.id, binding.org_id,
  binding.invitation_id, binding.flow_id, binding.user_id, binding.subject_hash, binding.email_hash, code])).digest("hex");
}
export function joinCodeMatches(binding: Binding, code: string, hash: string) {
 const actual = Buffer.from(joinCodeHash(binding, code), "hex");
 return /^[a-f0-9]{64}$/.test(hash) && timingSafeEqual(actual, Buffer.from(hash, "hex")) && /^\d{6}$/.test(code);
}
export type EmailCodeState = "send" | "code" | "code_wrong" | "code_expired" | "code_locked" | "send_locked";
export type EmailCodeView = { state: EmailCodeState; maskedEmail: string; requiresTotp: boolean; resendAt: number; resendBlocked?: boolean };
type CodeRow = Binding & { code_hash: string; sent_at: Date; expires_at: Date; wrong_attempts: number;
 voided_at: Date | null; consumed_at: Date | null; delivery: string };
type EmailAccount = JoinAccount & { email: string; email_confirmed_at: Date | null };

/** Lock order matches PR 1: contact advisory -> invitation -> flow -> LINE account -> contact -> auth principal. */
export async function emailJoinContextOn(c: Client, handle: string, proof: BrowserProof,
 verify?: { idToken?: string; sealedSubject?: string; resolve: SecretResolver }) {
 const peek = await flowOn(c, handle, proof);
 if (peek.kind !== "invite" || !await lineInviteJoinOn(c, peek.org_id, peek.persona)) return null;
 if (!peek.contact_id || !peek.invitation_id || !peek.invitation_hash) rejectLine(404, "not_found");
 await lockPortalContact(c, peek.contact_id);
 const invitation = await inviteOn(c, peek.invitation_id, peek.invitation_hash);
 const f = await flowOn(c, handle, proof, true);
 if (f.org_id !== invitation.org_id || f.contact_id !== invitation.contact_id || invitation.kind !== f.persona
  || f.invitation_id !== invitation.id || f.invitation_hash !== invitation.code_hash) rejectLine(404, "not_found");
 if (verify?.idToken) await verifyFlowOn(c, f, verify.idToken, verify.resolve);
 if (!f.verified_hash) rejectLine(401, "invalid_line_token");
 if (verify) await restoreSubjectOn(c, f, verify.sealedSubject, verify.resolve);
 await lockLineAccountOn(c, f.verified_hash);
 const contact = (await c.query(`SELECT c.*,u.email login_email FROM contacts c LEFT JOIN auth.users u ON u.id=c.user_id
  WHERE c.org_id=$1 AND c.id=$2 AND c.archived_at IS NULL AND ${contactRoleSql(3)} FOR UPDATE OF c`, [f.org_id, f.contact_id, f.persona])).rows[0];
 if (!contact || !await invitedPlaceAllowedOn(c, f, invitation)) rejectLine(404, "not_found");
 if (mintedLoginEmail(contact.login_email ?? "")) {
  // Accept delegates to the authoritative locked join/refusal in acceptLineLink.
  // A send request for an eligible minted wizard principal has no email-code context (no real inbox yet).
  if (verify || await mintedWizardJoinOn(c, f, contact.user_id, contact.login_email)) return null;
  rejectLine(409, "contact_company", await joinCompanyOn(c, f.org_id));
 }
 const pinned = portalShownEmail(contact.login_email, invitation.email ?? contact.email);
 const target = normalizeEmail(pinned || "");
 if (mintedLoginEmail(target ?? "") || (!pinned && (mintedLoginEmail(invitation.email ?? "") || mintedLoginEmail(contact.email ?? ""))))
  rejectLine(409, "contact_company", await joinCompanyOn(c, f.org_id));
 if (!target) return null;
 const account = (await c.query<EmailAccount>(`SELECT id,email,email_confirmed_at,
  encrypted_password IS NOT NULL AND encrypted_password<>'' has_password,last_sign_in_at,${HOLD_LIMIT}
  FROM auth.users WHERE lower(btrim(email))=lower($1) FOR UPDATE`, [target])).rows[0];
 if (contact.user_id && account?.id !== contact.user_id) rejectLine(409, "contact_company", await joinCompanyOn(c, f.org_id));
 if (await ownerCannotJoinOn(c, f, account?.id ?? null)) rejectLine(409, "contact_company", await joinCompanyOn(c, f.org_id));
 const branch = await inviteJoinBranchOn(c, f, contact.user_id, account, pinned);
 if (branch !== "existing") return null;
 if (!account?.email_confirmed_at || !normalizeEmail(account.email) || mintedLoginEmail(account.email)) rejectLine(401, "reauth_required");
 const mfa = await emailJoinMfaOn(c, account.id);
 return { f, invitation, account, mfa };
}
export async function emailJoinMfaOn(c: Client, userId: string) {
 const row = (await c.query("SELECT enabled,totp_secret FROM user_mfa WHERE user_id=$1 FOR UPDATE", [userId])).rows[0];
 // Lock every membership to pin status changes until bind; firmRequiresMfa counts active memberships only.
 const memberships = (await c.query(`SELECT m.status, o.settings->>'require_2fa' required FROM org_members m
  JOIN organizations o ON o.id=m.org_id WHERE m.user_id=$1 FOR SHARE OF m,o`, [userId])).rows;
 return { required: row?.enabled === true || memberships.some(r => r.status === "active" && r.required === "true"), enabled: row?.enabled === true, secret: row?.totp_secret as string | undefined };
}
async function latestCodeOn(c: Client, f: LineFlow, user: string) {
 return (await c.query<CodeRow>(`SELECT * FROM app.plt59_email_codes WHERE flow_id=$1 AND user_id=$2
  AND subject_hash=$3 ORDER BY sent_at DESC,id DESC LIMIT 1 FOR UPDATE`, [f.id, user, f.verified_hash])).rows[0];
}
async function sendBudgetOn(c: Client, userId: string) {
 return (await c.query<{ n: number; resend_at: Date | null }>(`SELECT count(*)::int n,
  max(sent_at + CASE WHEN delivery='pending' AND voided_at IS NULL THEN interval '2 minutes' ELSE interval '60 seconds' END) resend_at FROM app.plt59_email_codes
  WHERE user_id=$1 AND sent_at>clock_timestamp()-interval '1 hour'`, [userId])).rows[0];
}
export async function emailCodeViewOn(c: Client, f: LineFlow, account: { id: string; email: string }): Promise<EmailCodeView> {
 const row = await latestCodeOn(c, f, account.id), mfa = await emailJoinMfaOn(c, account.id);
 const counts = await sendBudgetOn(c, account.id);
 const stalePending = row?.delivery === "pending" && Date.now() - row.sent_at.getTime() >= 120000;
 const state: EmailCodeState = row?.delivery === "failed" || stalePending ? "send" : row?.wrong_attempts === 5 ? "code_locked"
  : row && (row.voided_at || row.expires_at.getTime() <= Date.now()) ? "code_expired"
  : row && !row.consumed_at && row.delivery === "accepted" ? "code" : "send";
 return { state: counts?.n >= 5 && state !== "code" ? "send_locked" : state,
  maskedEmail: maskedJoinEmail(account.email), requiresTotp: mfa.required, resendBlocked: counts?.n >= 5, resendAt: counts?.resend_at?.getTime() ?? 0 };
}
export async function auditEmailCodeOn(c: Client, f: LineFlow, user: string, email: string, event: string, reason: string) {
 await c.query(`INSERT INTO audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,reason,new_row)
  VALUES($1,$2,'app','plt59_email_codes',$3,'update',$4,$5,$6::jsonb)`,
  [f.org_id, user, f.id, event, reason, JSON.stringify({ email: maskedJoinEmail(email) })]);
}

/** Dispatch only after the gated reservation commits; never hold DB locks during mail I/O. */
export async function deliverJoinCode(message: MailMessage, mail: typeof sendMail = sendMail): Promise<"accepted" | "failed"> {
 try {
  const sent = await mail(message, "joining_code");
  if (sent.ok) return "accepted";
  if (sent.reason !== MAIL_RECIPIENT_REFUSED) console.warn("plt59 join mail failed: provider_error");
 } catch {
  console.warn("plt59 join mail failed: sender_error");
 }
 return "failed";
}
export async function sendInviteEmailCode(handle: string, proof: BrowserProof, mail: typeof sendMail = sendMail) {
 const prepared = await lineTransaction(async c => {
  const ctx = await emailJoinContextOn(c, handle, proof);
  if (!ctx) {
   // The end date can pass while the card is open.
   const f = await flowOn(c, handle, proof);
   if (f.kind === "invite" && !await lineInviteJoinOn(c, f.org_id, f.persona)) rejectLine(409, "contact_company", await joinCompanyOn(c, f.org_id));
   rejectLine(404, "not_found");
  }
  const { f, account } = ctx;
  const counts = await sendBudgetOn(c, account.id);
  const error = counts.n >= 5 ? "send_locked" : counts.resend_at && Date.now() < counts.resend_at.getTime() ? "resend_wait" : null;
  if (error) { await auditEmailCodeOn(c, f, account.id, account.email, "plt59_email_failure", error); return { error } as const; }
  const previous = (await c.query<CodeRow>(`SELECT * FROM app.plt59_email_codes
   WHERE user_id=$1 AND sent_at>clock_timestamp()-interval '1 hour'`, [account.id])).rows;
  // Even a random six-digit collision must not make a superseded email valid again.
  let code: string;
  do { code = String(randomInt(0, 1000000)).padStart(6, "0"); }
  while (previous.some(row => joinCodeMatches(row, code, row.code_hash)));
  const id = randomUUID();
  const binding: Binding = { id, org_id: f.org_id, invitation_id: f.invitation_id!, flow_id: f.id,
   user_id: account.id, subject_hash: f.verified_hash!, email_hash: lineHash(account.email) };
  const hash = joinCodeHash(binding, code);
  await c.query("UPDATE app.plt59_email_codes SET voided_at=clock_timestamp() WHERE user_id=$1 AND voided_at IS NULL AND consumed_at IS NULL", [account.id]);
  await c.query(`INSERT INTO app.plt59_email_codes(id,org_id,invitation_id,flow_id,user_id,subject_hash,email_hash,code_hash)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [id,f.org_id,f.invitation_id,f.id,account.id,f.verified_hash,binding.email_hash,hash]);
  const company = await joinCompanyOn(c, f.org_id);
  const joinIdentity = await inviteJoinPlaceOn(c, f, ctx.invitation.lease_id);
  const emailCode = await emailCodeViewOn(c, f, account);
  const view = { lineJoin: true as const, persona: f.persona, verified: true, company, joinIdentity, emailCode, shownTerms: await shownTerms() };
  return { ctx, id, message: joinCodeMessage(account.email, code, company), view } as const;
 });
 if ("error" in prepared) rejectLine(429, prepared.error!);
 const delivery = await deliverJoinCode(prepared.message, mail);
 const { f, account } = prepared.ctx;
 const row = await lineTransaction(async c => {
  const updated = (await c.query<Pick<CodeRow, "sent_at" | "expires_at" | "voided_at">>(`UPDATE app.plt59_email_codes SET delivery=$2,
   voided_at=CASE WHEN $2='failed' THEN coalesce(voided_at,clock_timestamp()) ELSE voided_at END WHERE id=$1
   RETURNING sent_at,expires_at,voided_at`, [prepared.id, delivery])).rows[0];
  await auditEmailCodeOn(c, f, account.id, account.email,
   delivery === "failed" ? "plt59_email_failure" : "plt59_email_send", delivery);
  return updated;
 });
 if (delivery === "failed") rejectLine(503, "line_unavailable");
 if (!row) rejectLine(409, "code_expired");
 // No third transaction: the response is a snapshot of the reservation, adjusted for its delivery.
 const emailCode = prepared.view.emailCode;
 emailCode.state = row.voided_at || row.expires_at.getTime() <= Date.now() ? "code_expired" : "code";
 emailCode.resendAt = row.sent_at.getTime() + 60000;
 return prepared.view;
}

/** Errors are values until COMMIT: wrong attempts and masked audit survive, binding never does. */
export async function acceptInviteEmailCode(input: AuthInput & { flow: string; idToken?: string; sealedSubject?: string; emailCode?: string; consentTextKey?: string; portalConsent?: string; orgId?: string; contactId?: string },
 proof: BrowserProof, resolve: SecretResolver, meta: RequestMeta) {
 const result = await lineTransaction(async c => {
  const ctx = await emailJoinContextOn(c, input.flow, proof, { idToken: input.idToken, sealedSubject: input.sealedSubject, resolve });
  if (!ctx) return null;
  const { f, account, mfa, invitation } = ctx;
  const fail = async (error: string, status = 401) => {
   await auditEmailCodeOn(c, f, account.id, account.email, "plt59_email_failure", error);
   return { error, status, company: undefined } as const;
  };
  if (input.orgId && input.orgId !== f.org_id || input.contactId && input.contactId !== f.contact_id
   || input.email && normalizeEmail(input.email) !== normalizeEmail(account.email)) return fail("account_mismatch",409);
  if (input.consentTextKey !== "line.binding.v1") return fail("consent_required",403);
  const row = await latestCodeOn(c, f, account.id);
  if (!row) return fail("email_code_required");
  if (row.wrong_attempts >= 5) return fail("code_locked",429);
  if (row.voided_at || row.consumed_at || row.expires_at.getTime() <= Date.now() || row.email_hash !== lineHash(account.email)
   || row.delivery !== "accepted") return fail("code_expired");
  const { sessionOn } = await import("./login-link");
  const session = await sessionOn(c, input.sessionToken);
  if (session && session.user_id !== account.id) return fail("account_mismatch",409);
  // Preserve the existing identity/dead-flow refusals before requiring code-entry card consent.
  // Do not record wrong attempts or consume the challenge on an unticked card.
  if (input.portalConsent !== "true") return fail("consent_required",403);
  const matches = joinCodeMatches(row, input.emailCode ?? "", row.code_hash);
  // Only after the right code. Nothing is written, not even in the inviting company's record, and the code stays good.
  if (matches) {
   const refuse = async (error: "cannot_join" | "contact_company" | "staff_account") => ({ error, status: 409, company: await joinCompanyOn(c, f.org_id) } as const);
   if (await waitsForAnotherInvitationOn(c, account.id, f.contact_id)) return refuse("cannot_join");
   if (await staffAccountOn(c, account.id)) return refuse("staff_account");
   if (await hereAlreadyOn(c, f, account.id)) return refuse("contact_company");
  }
  let factor = !mfa.required;
  if (matches && !factor && mfa.enabled && mfa.secret && input.secondFactor) {
   // One count per person with the web sign-in. While they wait, no authenticator code is read.
   if (!secondStepCounted(c, account.id, "2fa")) return fail("rate_limited", 429);
   factor = verifyTotp(mfa.secret, input.secondFactor);
   if (factor) await clearSecondStep(c, account.id, "2fa");
  }
  if (!matches || !factor) {
   await c.query(`UPDATE app.plt59_email_codes SET wrong_attempts=wrong_attempts+1,
    voided_at=CASE WHEN wrong_attempts>=4 THEN clock_timestamp() ELSE voided_at END WHERE id=$1`, [row.id]);
   return fail(row.wrong_attempts >= 4 ? "code_locked" : "code_wrong", row.wrong_attempts >= 4 ? 429 : 401);
  }
  // Any downstream error rolls back consumption, contact, invitation, audit and session together.
  await c.query("UPDATE app.plt59_email_codes SET consumed_at=clock_timestamp() WHERE id=$1", [row.id]);
  await c.query("UPDATE contacts SET user_id=$3 WHERE org_id=$1 AND id=$2 AND (user_id IS NULL OR user_id=$3)", [f.org_id,f.contact_id,account.id]);
  const done = await finishInviteLinkOn(c, f, account.id, invitation, input.consentTextKey, meta, input.sessionToken, true);
  await auditEmailCodeOn(c, f, account.id, account.email, "plt59_email_bind", "bound");
  return done;
 }).catch(async error => {
  // Best effort after rollback. Invalid/expired/foreign proofs cannot manufacture an audit scope.
  try {
   await lineTransaction(async c => {
    const ctx = await emailJoinContextOn(c, input.flow, proof);
    if (ctx) await auditEmailCodeOn(c, ctx.f, ctx.account.id, ctx.account.email,
     "plt59_email_failure", error instanceof LineError && error.code === "identity_conflict" ? "identity_conflict" : "bind_failed");
   });
  } catch { /* No credentials, raw errors or addresses in fallback logs. */ }
  throw error;
 });
 if (result && "error" in result) throw new LineError(result.status, result.error, result.company);
 return result;
}
