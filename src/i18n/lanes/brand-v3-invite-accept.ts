import type { Locale } from "../index";

// B-005 S1 — R14-ACCEPT (Round 14, Ron 「all a」), R17-ACCEPT-NOLINE / R17-ACCEPT-EMAIL (Round 17, Ron 「All a」),
// R10-JOIN-DEAD (Round 10). P52 strings as approved, in their Round 16 formal-tone versions where the table lists
// them (tone-formal-r16.md: 「此加入連結已失效…」, 「之後可在「登入方式」新增…」, 「已有帳號？登入後加入」; the dead-link title
// follows rule 「句尾「了」→「已…」」). Field labels, hints and errors reuse today's approved keys (zh-TW.json).
const copy = {
  "zh-TW": {
    brand: "租多啦", context: "{company}邀請你", title: "加入{company}", lead: "{company}邀請你加入租多啦",
    identity: "身分", tenant: "租客", owner: "屋主", roleSep: "・", placeSep: "、",
    lineJoinNote: "加入後用這個 LINE 登入，通知也會傳到這個 LINE。", joined: "已加入{company}",
    line: "用 LINE 加入", email: "用 Email 加入",
    multi: "之後可在「登入方式」新增其他方式，皆為同一個帳號。", existing: "已有帳號？登入後加入",
    create: "建立帳號並加入", signin: "登入並加入",
    deadTitle: "加入連結已失效", dead: "此加入連結已失效，請向{company}的管理員索取新的連結。",
  },
  en: {
    brand: "Condola", context: "Invitation from {company}", title: "Join {company}", lead: "{company} invited you to join Condola",
    identity: "Role", tenant: "Tenant", owner: "Owner", roleSep: " · ", placeSep: ", ",
    lineJoinNote: "Use this LINE account to sign in and receive notifications after joining.", joined: "Joined {company}",
    line: "Join with LINE", email: "Join with email",
    multi: "You can add other sign-in methods later under “Sign-in methods”. It is all one account.", existing: "Already have an account? Sign in to join",
    create: "Create account and join", signin: "Sign in and join",
    deadTitle: "This join link has expired", dead: "This join link is no longer valid. Ask the admin at {company} for a new one.",
  },
} as const;
export type InviteAcceptCopy = (typeof copy)["zh-TW"] | (typeof copy)["en"];
export function inviteAcceptCopy(locale: Locale): InviteAcceptCopy { return copy[locale]; }
