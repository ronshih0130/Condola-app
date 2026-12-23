import type { Locale } from "../index";

/** MGT-204: adopted with its strings by the CoS (stories.md, 2026-12-22). Read by administrators and managers only. The lease page is zh-TW only (MGT-180). */
const copy = {
  "zh-TW": {
    add: "新增另一位租客", title: "共同承租人", note: "每位租客各自加入租多啦。帳單仍是一張，不會拆開。",
    joins: (name: string) => `${name}已在使用租多啦。新增後，對方就會看到這份租約。`,
    paper: "請先確認紙本租約上有這位租客的姓名和簽名。", save: "新增", cancel: "取消",
    addedInvite: (name: string) => `已新增${name}。請把邀請連結傳給對方。`, added: (name: string) => `已新增${name}。`,
    exists: (name: string) => `${name}已經是這份租約的租客。`,
    unfinishedAdmin: "簽署尚未完成，無法新增租客。如需新增，請先作廢此份簽署，新增後再重新送出。",
    unfinished: "簽署尚未完成，無法新增租客。請由管理員作廢該份簽署後，再新增。",
    online: "這份租約已在線上簽署完成，無法再新增租客。",
    remove: "移除", removeTitle: (name: string) => `將${name}移出這份租約？`,
    removeInvite: "這份租約的邀請連結會失效。", removeKept: (name: string) => `${name}的資料會保留在「租客」。`,
    joined: (name: string) => `${name}已加入，無法移除。`,
  },
  en: {
    add: "Add another tenant", title: "Co-tenant", note: "Each tenant joins Condola on their own. There is still one bill; it isn't split.",
    joins: (name: string) => `${name} already uses Condola and will see this lease as soon as you add them.`,
    paper: "First check that the paper lease has this tenant's name and signature.", save: "Add", cancel: "Cancel",
    addedInvite: (name: string) => `${name} was added. Send them their invitation link.`, added: (name: string) => `${name} was added.`,
    exists: (name: string) => `${name} is already a tenant on this lease.`,
    unfinishedAdmin: "Signing isn't finished, so no tenant can be added. Void this signing first, add the tenant, then send it again.",
    unfinished: "Signing isn't finished, so no tenant can be added. Ask an administrator to void it first.",
    online: "This lease was signed online. No tenant can be added to it.",
    remove: "Remove", removeTitle: (name: string) => `Remove ${name} from this lease?`,
    removeInvite: "The invitation link for this lease will stop working. ", removeKept: (name: string) => `${name}'s entry stays under Tenants.`,
    joined: (name: string) => `${name} has joined and can't be removed.`,
  },
};
export const mgt204Copy = (locale: Locale) => copy[locale];
/** AC5. Only an administrator can void a signing, so everybody else reads who can. */
export const coTenantBlockText = (blocked: "unfinished" | "online", admin: boolean, locale: Locale = "zh-TW") =>
  copy[locale][blocked === "online" ? "online" : admin ? "unfinishedAdmin" : "unfinished"];
