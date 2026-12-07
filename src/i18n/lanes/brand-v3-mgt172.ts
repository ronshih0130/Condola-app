import type { Locale } from "../index";

// MGT-172 / Round 40, Ron approved 2026-12-07. EN draft.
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
  linkReview: "建立後，請在租約頁複製連結，用 LINE 傳給租客。",
  joinedReview: "建立後，系統會通知租客簽署。",
  emailCreated: "租約已建立。邀請已寄到 {email}，租客點開即可加入並簽署。",
  linkCreated: "租約已建立。請複製連結，用 LINE 傳給租客。",
  joinedCreated: "租約已建立，已通知租客簽署。",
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
  linkReview: "Once created, copy the link on the lease page and send it to the tenant via LINE.",
  joinedReview: "Once created, the system will notify the tenant to sign.",
  emailCreated: "Lease created. The invitation was sent to {email}; the tenant can open it to join and sign.",
  linkCreated: "Lease created. Copy the link and send it to the tenant via LINE.",
  joinedCreated: "Lease created. The tenant has been notified to sign.",
  leaseCreated: "Lease created.", // i_lease_created first clause
  copied: "Link copied",
};
export function mgt172Copy(locale: Locale) { return locale === "en" ? en : zh; }


// AC6: the selection is ready for a wizard that supplies reviewed signing input.
// Do not promise these outcomes on the legacy create path without that input.
export function mgt172Step8Sentence(locale:Locale, tenant:{joined:boolean;hasEmail:boolean}) {
  const c=mgt172Copy(locale);
  return tenant.joined ? c.joinedReview : tenant.hasEmail ? c.emailReview : c.linkReview;
}
