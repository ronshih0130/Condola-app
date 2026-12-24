// MGT-180 lease page (Round 50), zh-TW only; English is not approved, so an EN session keeps the shipped lease page.
// Sources (hub stories.md "### MGT-180", Ron 12/15 on cards relayed by the CoS):
//  - copy card 「照這樣核准 (Recommended)」: cancelled … noTenant, notSent, activePast, noBills, terms, place;
//  - tab set 「六個，含繳款 (Recommended)」 (MGT-180-AC2): the six tab names; 續約 is the built renewal entry word;
//  - crumb and the not-joined leads: Round 20 Q2 = A (B-071 note, "lease page head"), approved 11/23;
//  - 整戶 and the 戶 title: MGT-178-AC1; the owner form 屋主{稱呼}: MGT-158-AC1.
//  - movesOut: hub partner-walk-words-1224.md, part 4 (Design 12/24).
// Every other word on the page reuses an existing lane (tenant-one, mgt174, mgt173, money, esign, renewal, b124).
export const mgt180Copy = {
  crumb: "租約 › {物件}・{名字}",
  titleUnit: "{物件}・{戶} {房間}",
  wholeUnit: "整戶",
  owner: "屋主{name}",
  cancelled: "此租約已取消。",
  terminated: "此租約已於 {date} 提前終止。",
  noTenant: "此租約尚未指定租客。",
  notSent: "此租約尚未送出簽署。",
  activePast: "{姓名}住{房間}，租約已於 {date} 到期。",
  movesOut: "{姓名}住{房間}，預定 {date} 搬離。",
  notJoinedMany: "{n} 位租客尚未加入租多啦。",
  noBills: "尚無帳單。",
  terms: "租約條件",
  place: "物件與房間",
  tabs: { summary: "概要", pay: "繳款", fees: "費用", deposit: "押金", handover: "點交", settlement: "退租結算" },
} as const;
