/** MGT-226: where 「查看回報」 opens a waiting report. With daily_ops_pay_confirm ON that is its 確認已繳款 panel, which opens in any
 * month. Without the panel, the older list asks on the report's own row. */
export const reportHref = (panel: boolean, paymentId: string) => panel ? `/m/payments?tab=yours&confirm=${encodeURIComponent(paymentId)}`
  : `/m/payments/list?ask=${encodeURIComponent(paymentId)}#payment-${encodeURIComponent(paymentId)}`;
