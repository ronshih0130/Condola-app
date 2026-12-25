import { reminderEvidenceCopy } from "../../i18n/lanes/notification-center";

/** PLT-58-AC4 / approved data-components-spec §5. Canonical keys are independent of display locale.
 * Do not infer tones for unlisted labels; record them in OPEN-QUESTIONS before a spec amendment. */
export const statusTones = {
  manager: {
    "逾期未繳": "danger",
    // Spec-Change: MGT-175-AC2 (same urgency as MGT-173).
    "邀請寄送失敗": "danger",
    // MGT-181-AC3, Round 52: the approved no-channel warning.
    [reminderEvidenceCopy["zh-TW"].no_channel]: "danger",
    "已加入・尚未建立租約": "warn",
    "逾期 N 天": "danger",
    "不同意電子簽署": "danger",
    "簽署已過期": "danger",
    "身分驗證未通過": "danger",
    "已回報・待確認": "warn",
    "待派工": "warn",
    "待補": "warn",
    "待補資料": "warn",
    "待核對證件": "warn",
    "待你回覆・N 小時": "warn",
    "待你簽署": "warn",
    "尚未確認": "warn",
    "待繳": "info",
    "部分已繳": "info",
    "已退租・待收": "info",
    "處理中": "info",
    "已派工": "info",
    "待到場": "info",
    "待約時間": "info",
    "待租客確認": "info",
    "等師傅提時間": "info",
    "待屋主核准": "info",
    "待簽署": "info",
    "邀請中": "info",
    "已送出": "info",
    "進行中": "info",
    "待接單": "info",
    "已繳": "ok",
    "已簽署": "ok",
    "已完成": "ok",
    "已核准": "ok",
    "使用中": "ok",
    "已加入": "ok",
    "已付清": "ok",
    "已用押金扣抵": "mute",
    "未到期": "mute",
    "草稿": "mute",
    "已結束": "mute",
    "已作廢": "mute",
    "已更正": "mute",
    "已轉呆帳": "mute",
    "已撤回": "mute",
    "已刪除": "mute",
    "已過期": "danger",
    "即將到期": "warn",
    "待出租": "warn",
    "即將空出": "warn",
    "續租倒數": "warn",
    "屋主退回了估價": "warn",
    "屋主要求補充資料": "warn",
    "新進": "warn",
    "已分類": "warn",
    "招租中": "info",
    "待簽約": "info",
    "待加入並簽署": "info",
    "已指派": "info",
    "出租中": "ok",
    "估價已核准": "ok",
    "已解決": "ok",
    "已結案": "ok",
    "已取消": "mute",
    "租約草稿": "mute",
    "待確認": "mute",
    "未加入": "info",
    "暫停": "mute",
    "停用": "mute",
    "提前結束": "mute",
    // data-components-spec §5, 2026-11-29 rows (hub #232, B-071 續約頁).
    "要續約": "ok",
    "依授權規則：交給管理方": "ok",
    "尚未決定": "warn",
    "不續約": "warn",
    "有變動": "warn",
    "已修改": "mute",
    // MGT-169 (Ron 2026-11-29, Round 35 「A 全部核准 (Recommended)」): R35-BILL-PART danger 「未產生」; the staff
    // 看紀錄 tag 「未通過」 is grey like the approved 已撤回 (MGT-169-AC3).
    // MGT-170 / Round 37 (Ron 2026-12-06)
    "未列帳": "warn",
    "未產生": "danger",
    "未通過": "mute",
  },
  maintenance: { "待派工": "info" },
} as const;
export type ManagerStatus = keyof typeof statusTones.manager;
export type StatusTone = (typeof statusTones.manager)[ManagerStatus];
export const statusIcons = { danger: "i-alert", warn: "i-wait", info: "i-prog", ok: "i-ok", mute: null } as const;
export type StatusViewerRole = "admin" | "manager" | "accountant" | "maintenance";
export function managerStatusTone(status: string, viewerRole: StatusViewerRole = "manager"): StatusTone | null {
  const key = /^逾期 \d+ 天$/.test(status) ? "逾期 N 天"
    : /^待你回覆・\d+ 小時$/.test(status) ? "待你回覆・N 小時" : status;
  if (viewerRole === "maintenance" && Object.hasOwn(statusTones.maintenance, key)) return statusTones.maintenance[key as keyof typeof statusTones.maintenance];
  return Object.hasOwn(statusTones.manager, key) ? statusTones.manager[key as ManagerStatus] : null;
}
