// B-042b 新增物件 (R2-UNIT-NEW). zh-TW only, every value quoted from an approved source: hub
// 07-brand/brand-3.0-1113/b042b-package-1214.md r2, the round-2 frame and R19-LGATE 「出租人」 block in brand-3.0.html,
// and create-flows-1111 mockup states u-new, u-new-whole, u-new-rooms, u-new-err, u-owner, u-owner-new, u-saving,
// u-save-fail (APPROVED 2026-11-11). No new strings (P52). English is pending Design, so en shows these too.

/** Package §5 copy card (P52), approved by Ron 2026-12-14 23:30 PT (單位→物件). One constant each. */
export const B042B_PENDING_COPY = {
  stepLead: "先填物件名稱和出租方式，其他之後再補。",
  stepperUnit: "物件",
  createButton: "建立物件",
} as const;

export const propertyNewCopy = {
  ...B042B_PENDING_COPY,
  stepperOwner: "屋主",
  name: "物件名稱",
  namePlaceholder: "例：民生東路三段 25 號",
  nameHelp: "輸入開頭會自動帶出現有物件（例：民生東路三段 25 號）。",
  unitLabel: "單位號碼",
  unitLabelPlaceholder: "例：A 戶、301 室",
  unitLabelHelp: "這只是用來辨認各單位的代號，不是地址，也不是樓層。可以先不填，沒填時會顯示「整戶」。",
  rentalMode: "出租方式",
  whole: "整層出租",
  wholeDescription: "整戶租給一組租客",
  byRoom: "分房出租",
  byRoomDescription: "套房、雅房，一戶分成多間各自招租",
  rentalModeError: "請選擇一種出租方式。",
  // u-new-err top summary, verbatim 「還有 1 個欄位要填：出租方式。」; {n} and {欄位} fill the same sentence for 物件名稱.
  missingSummary: "還有 {n} 個欄位要填：{欄位}。",
  roomCount: "房間數",
  roomRange: "1–30 間",
  roomHelp: "房號可之後再改；房型（套房／雅房）不必現在填。",
  roomPrefix: "房間",
  fewerRooms: "減少房間數",
  moreRooms: "增加房間數",
  next: "下一步：屋主",
  // 「將建立」 side panel (u-new … u-save-fail; the round-2 frame).
  summary: "將建立",
  notChosen: "尚未選擇",
  empty: "—",
  rooms: "房間",
  roomsCount: "{n} 間",
  owner: "屋主",
  wholeFallback: "未填代號，顯示為「整戶」。",
  summaryFoot: "送出後可立即邀請租客，屋主與金流可之後再補。",
  // Step 2: u-owner + R19-LGATE 「出租人」 options (「我自己就是屋主」 is out of B-042b, package r2 §2).
  ownerLead: "屋主之後也能補。想快點開始，直接選第一項或先跳過。",
  existingOwner: "選現有屋主",
  existingOwnerDescription: "從已建立的屋主挑一位",
  newOwner: "新增屋主（只要姓名）",
  newOwnerDescription: "只填姓名，手機、Email 選填",
  ownerSearch: "搜尋屋主姓名",
  // Under each owner, so two with one name can be told apart.
  ownerPhoneTail: "電話末三碼 {digits}",
  ownerNoPhone: "尚未填寫電話",
  ownerProperties: "物件：{names}",
  ownerPropertiesMore: "物件：{names} 等 {n} 個",
  ownerNoProperty: "尚無物件",
  skip: "先跳過屋主，建立物件", // adopted 2026-12-22
  ownerName: "屋主姓名",
  moreContact: "加上手機或 Email（選填）",
  phone: "手機",
  phonePlaceholder: "例：0912-345-678",
  phoneHelp: "只存成聯絡資料，不會自動傳訊息。",
  email: "Email",
  emailPlaceholder: "例：owner@example.com",
  // u-saving / u-save-fail (GS-02).
  saving: "建立中…",
  savingLine: "正在建立「{名稱}」…",
  failed: "沒有存成功，請再試一次。",
  retry: "再試一次",
  // Package §3: R41-PROP-NEW toast (create-flows pattern 「已建立 {名稱}」).
  created: "已建立 {物件}",
} as const;
