import type { Locale } from "../index";

// MGT-172 / Round 40, Ron approved 2026-12-07; the share-or-copy sentences 2026-12-19. EN draft.
const zh = {
  sendInvite: "送出邀請",
  inviteSent: "邀請已寄到 {email}",
  inviteCreated: "邀請已建立",
  linkSentence: "把這個連結傳給{name}，他用 LINE 打開即可加入。系統不會發簡訊給他。",
  qrCode: "顯示 QR code",
  invited: "已邀請・尚未加入",
  joined: "已加入・尚未建立租約",
  rentMonth: "{month} 月租金",
  todayFailure: "邀請寄送失敗・{name}",
  sendFailed: "寄送失敗，請確認 Email 後再寄一次。",
  emailReview: "建立後，系統會寄邀請給租客，租客點開即可加入並簽署。",
  linkReview: "建立後，請在租約頁分享或複製連結，傳給租客。",
  joinedReview: "建立後，系統會通知租客簽署。",
  // 12/22 corrections (MGT-172-AC6, AC9; ADOPTED): shown until the signing Email really goes out.
  joinedReviewRemind: "建立後，租客登入後即可在首頁簽署。系統不會寄出 Email 或 LINE，請提醒租客。",
  noSigningReview: "建立後不會自動送出簽署。",
  emailCreated: "租約已建立。邀請已寄到 {email}，租客點開即可加入並簽署。",
  linkCreated: "租約已建立。請分享或複製連結，傳給租客。",
  joinedCreated: "租約已建立，已通知租客簽署。",
  joinedCreatedRemind: "租約已建立。請提醒租客登入簽署。",
  // Approved: MGT-162-AC6 (round 19, Ron 「All A 除了第六點…」 2026-11-23, hub 0184b59b); reused for MGT-172 no-file create
  // (hub stories.md:1864,1942; screens.md:1357 R19-UNIT-AFTER, :1631 R40-CREATED-NOFILE; CoS 2026-12-07).
  leaseCreated: "租約已建立。",
  copied: "已複製連結",
};
const en: typeof zh = {
  sendInvite: "Send invitation",
  inviteSent: "Invitation sent to {email}",
  inviteCreated: "Invitation created",
  linkSentence: "Send this link to {name}; they can open it in LINE to join. The system will not send an SMS.",
  qrCode: "Show QR code",
  invited: "Invited · not yet joined",
  joined: "Joined · lease not yet created",
  rentMonth: "Rent for month {month}",
  todayFailure: "Invitation delivery failed · {name}",
  sendFailed: "Delivery failed. Please check the email address and try again.",
  emailReview: "Once created, the system will email the tenant an invitation to join and sign.",
  linkReview: "Once created, share or copy the link on the lease page and send it to the tenant.",
  joinedReview: "Once created, the system will notify the tenant to sign.",
  joinedReviewRemind: "Once created, the tenant can sign from their home page after signing in. We won't send an email or LINE message, so please remind them.",
  noSigningReview: "Creating the lease does not send it for signing.",
  emailCreated: "Lease created. The invitation was sent to {email}; the tenant can open it to join and sign.",
  linkCreated: "Lease created. Share or copy the link and send it to the tenant.",
  joinedCreated: "Lease created. The tenant has been notified to sign.",
  joinedCreatedRemind: "Lease created. Please remind the tenant to sign in and sign.",
  leaseCreated: "Lease created.", // i_lease_created first clause
  copied: "Link copied",
};
export function mgt172Copy(locale: Locale) { return locale === "en" ? en : zh; }


// AC6: the selection is ready for a wizard that supplies reviewed signing input.
// Do not promise these outcomes on the legacy create path without that input.
// `emailLive` is realEmailLaneEnabled, decided on the server; without it nothing is promised as sent (MGT-160-AC11).
export function mgt172Step8Sentence(locale:Locale, tenant:{joined:boolean;hasEmail:boolean;emailLive?:boolean}) {
  const c=mgt172Copy(locale);
  if (tenant.joined) return tenant.emailLive ? c.joinedReview : c.joinedReviewRemind;
  return tenant.hasEmail && tenant.emailLive ? c.emailReview : c.linkReview;
}
