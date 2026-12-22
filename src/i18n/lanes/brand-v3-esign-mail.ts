/** Round 24 All A (2026-11-24), stories TEN-60-AC10/AC11. No English approval or fallback. */
export type ApprovedMailCopy = Readonly<{
  approved: true;
  approval: string;
  version: string;
  subject: string;
  /** Plain text template. HTML is escaped and generated from this same approved source. */
  body: string;
}>;
export type ApprovedSigningCopy = ApprovedMailCopy & Readonly<{ legalNotice: string; cta: string; pendingBody?: string }>;
export type EsignMailCatalog = Readonly<{
  code: ApprovedMailCopy | null;
  signing: ApprovedSigningCopy | null;
}>;
const approval = 'Round 24 All A; hub PR #98 ff07f99e; TEN-60-AC10/AC11';
export const esignMailCatalog: EsignMailCatalog = {
  code: {
    approved: true, approval, version: 'r24-20261124-zh-TW',
    subject: '租多啦｜簽署身分驗證碼',
    body: [
      '你的驗證碼：{code}',
      '請於 {minutes} 分鐘內在簽署頁面輸入此驗證碼，以確認是你本人。',
      '驗證碼僅能使用一次；重新寄送後，先前的驗證碼即失效。',
      '如你並未進行簽署，請忽略此信，或聯絡{company}。',
      '租多啦不會以電話或訊息向你索取驗證碼。',
    ].join('\n'),
  },
  signing: {
    approved: true, approval: approval + '; subject: signing walk 2026-12-22', version: 'walk-20261222-zh-TW',
    subject: '租多啦｜{company}邀請你簽署租約（{place}）',
    body: '{company}邀請你簽署{property}的租約，簽署期限為 {deadline}。',
    pendingBody: '{company}邀請你加入租多啦並簽署{property}的租約，簽署期限為 {deadline}。\n加入後將直接進入簽署步驟。',
    legalNotice: [
      '電子形式同意須知',
      '{company}邀請你以電子方式簽署本租約，簽署期限為 {deadline}。',
      '是否同意以電子方式簽署，請於簽署頁面第 1 步選擇；收到此信不代表你已同意。',
      '如不同意以電子方式簽署，可改為紙本簽約。',
      '簽署期限過後，尚未簽署的人即無法簽署。',
    ].join('\n'),
    cta: '前往簽署',
  },
};
export const esignMailLocales: Readonly<Partial<Record<string, EsignMailCatalog>>> = { 'zh-TW': esignMailCatalog };
