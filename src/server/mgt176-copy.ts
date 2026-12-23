// Round 46 approved strings (MGT-176-AC2/3/5/6/9/10).
export const payeeTitle="租金匯給誰";
export const payeePageTitle="匯款帳戶";
export const ownerNotice="管理方修改了你的匯款帳戶";
// MGT-176-AC3 待補 r16 swap (hub #398), approved by Ron 「可以的」 2026-12-09 (hub #402).
export const coownedMissing="共有物件的匯款帳戶尚未設定";
/** The chosen owner account can no longer be used, for example after a cancelled join (PLT-77-AC3): staff choose again. */
export const payeeToChoose=(v:{resolvedMode:string|null;accountId:string|null;previous:unknown})=>v.resolvedMode==="owner"&&!!v.accountId&&!v.previous;
/** The account a save says it replaces. One that can no longer be used has no details to show, but the server still compares it. */
export const payeeReplaced=(v:{resolvedMode:string|null;accountId:string|null;previous:{id:string}|null})=>v.previous?.id??(payeeToChoose(v)?v.accountId:null);
export const tenantNotice=(month:number)=>"自 "+month+" 月起匯款帳戶已更新，請匯到下方帳戶。";
