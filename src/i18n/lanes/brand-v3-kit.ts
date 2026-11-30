// Brand 3.0 basic components and their gallery: hub 07-brand/brand-3.0-1113/components-basic-spec.md (PROPOSED until
// Ron approves the gallery once, §10). zh-TW only, each value the Chinese wording of that spec (its headings, its tables
// and the approved strings it quotes; never mixed with code identifiers), data-components §5, hub #251, or tone-formal-r16 (APPROVED 2026-11-23). No new strings (P52). The gallery's sample
// copy otherwise comes from the existing approved lanes, imported in src/components/v3/kit/gallery.tsx.
export const kitCopy = {
  // §4 標籤: 「（必填）」「（選填）」 as plain text after the label.
  required: "（必填）",
  optional: "（選填）",
  // §2.2 小標記: 「目前此筆」, grey, no icon (Ron via the Design Session, hub #251: 「A「目前此筆」，灰色無圖示」).
  currentMark: "目前此筆",
} as const;

export const kitGalleryCopy = {
  title: "元件一覽頁", // §8
  sections: {
    button: "按鈕", // §2.1
    pill: "膠囊", // §2.2
    card: "卡片", // §3
    field: "欄位", // §4
    table: "表格與清單列", // §5
    empty: "空白狀態", // §6.1
    toast: "提示", // §6.2
    notice: "提示條", // §6.2
    skeleton: "載入骨架", // §7
  },
  states: {
    // §2.1 種類 / 大小 / 狀態
    solid: "實心", outline: "外框", text: "文字", danger: "危險",
    regular: "一般按鈕", block: "手機整列按鈕", sm: "小按鈕",
    hover: "滑過", disabled: "停用", busy: "處理中", focus: "焦點",
    inRow: "放在表格列或清單列裡時，自動改成外框",
    // §2.2
    status: "狀態標籤", options: "選項膠囊", mark: "小標記",
    // §3
    card: "一般卡片", flush: "內距 0", // the spec's `flush` row: 「內距 0，用來放表格」
    // §4
    input: "輸入框", help: "說明", error: "錯誤", readOnly: "唯讀", choice: "選項",
    formError: "整張表單存不進去時", focusError: "送出時焦點移到第一個錯誤欄位",
    // §5
    table: "表格", listRows: "清單列（卡片裡的列）",
    // §6.1
    page: "整頁", inCard: "卡片內", noSearch: "搜尋沒有結果", noFilter: "篩選沒有結果", noPermission: "沒有權限的角色",
    // §6.2
    toastPlain: "沒有按鈕的提示", toastUndo: "有「復原」的提示",
    // data-components §5 色調 column: info 藍綠, warn 黃, danger 紅, ok 綠.
    info: "藍綠", warn: "黃", dangerTone: "紅", ok: "綠",
    // §7
    line: "文字行", blockShape: "區塊", rows: "表格列",
  },
  // tone-formal-r16 § 報修與廠商 (APPROVED): the warn-tone notice sample (gallery use confirmed, hub #251).
  warnSample: "尚未設定金額上限，任何維修都會先徵詢你",
} as const;
