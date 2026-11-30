// Brand 3.0 basic components and their gallery: hub 07-brand/brand-3.0-1113/components-basic-spec.md (PROPOSED until
// Ron approves the gallery once, §10). zh-TW only, each value verbatim from that spec (its headings, its tables and the
// approved strings it quotes) or from tone-formal-r16 (APPROVED 2026-11-23). No new strings (P52). The gallery's sample
// copy otherwise comes from the existing approved lanes, imported in src/components/v3/kit/gallery.tsx.
export const kitCopy = {
  // §4 標籤: 「（必填）」「（選填）」 as plain text after the label.
  required: "（必填）",
  optional: "（選填）",
  // §2.2 小標記: the spec's example 「目前這筆」 conflicts with tone-formal-r16 (「這筆」 → 「此筆」), so the gallery shows
  // this neutral placeholder until Ron chooses the wording (listed for the batched card).
  markPlaceholder: "—",
} as const;

export const kitGalleryCopy = {
  title: "元件一覽頁", // §8
  sections: {
    button: "按鈕（Button）", // §2 / §2.1
    pill: "膠囊（Pill）", // §2 / §2.2
    card: "卡片（Card）", // §3
    field: "欄位（Field）", // §4
    table: "表格（DataTable）與清單列", // §5
    empty: "空白狀態（EmptyState）", // §6.1
    toast: "提示（Toast）", // §6.2
    notice: "提示條（Notice）", // §6.2
    skeleton: "載入骨架（Skeleton）", // §7
  },
  states: {
    // §2.1 種類 / 大小 / 狀態
    solid: "實心 solid", outline: "外框 outline", text: "文字 text", danger: "危險 danger",
    regular: "一般按鈕", block: "手機整列按鈕 block", sm: "小按鈕 sm",
    hover: "滑過", disabled: "停用", busy: "處理中", focus: "焦點",
    inRow: "放在表格列或清單列裡時，自動改成外框",
    // §2.2
    status: "狀態標籤", options: "選項膠囊", mark: "小標記",
    // §3
    card: "一般卡片", flush: "flush",
    // §4
    label: "標籤", input: "輸入框", help: "說明", error: "錯誤", readOnly: "唯讀", choice: "選項", spacing: "欄位間距",
    formError: "整張表單存不進去時", focusError: "送出時焦點移到第一個錯誤欄位",
    // §5
    table: "表格", listRows: "清單列（卡片裡的列）",
    // §6.1
    page: "整頁", inCard: "卡片內", noSearch: "搜尋沒有結果", noFilter: "篩選沒有結果", noPermission: "沒有權限的角色",
    // §6.2
    toastPlain: "沒有按鈕的提示", toastUndo: "有「復原」的提示", info: "info", warn: "warn", dangerTone: "danger", ok: "ok",
    // §7
    line: "文字行", blockShape: "區塊", rows: "表格列",
  },
  // tone-formal-r16 § 報修與廠商 (APPROVED): a warn-tone sample for the notice.
  warnSample: "尚未設定金額上限，任何維修都會先徵詢你",
} as const;
