/** PLT-58-AC4 / approved data-components-spec §5. Canonical keys are independent of display locale.
 * Do not infer tones for unlisted labels; record them in OPEN-QUESTIONS before a spec amendment. */
export const statusTones = {
  manager: {
    "逾期未繳": "danger",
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
    "未到期": "mute",
    "草稿": "mute",
    "已結束": "mute",
    "已作廢": "mute",
    "已轉呆帳": "mute",
    "已撤回": "mute",
  },
} as const;
export type ManagerStatus = keyof typeof statusTones.manager;
export type StatusTone = (typeof statusTones.manager)[ManagerStatus];
export const statusIcons = { danger: "i-alert", warn: "i-wait", info: "i-prog", ok: "i-ok", mute: null } as const;
export function managerStatusTone(status: string): StatusTone | null {
  const key = /^逾期 \d+ 天$/.test(status) ? "逾期 N 天"
    : /^待你回覆・\d+ 小時$/.test(status) ? "待你回覆・N 小時" : status;
  return Object.hasOwn(statusTones.manager, key) ? statusTones.manager[key as ManagerStatus] : null;
}
