/** MGT-195-AC1: what 「確認已繳款」 sends about the bills it showed. It always sends a value: showing no bill is said as well,
 * so a bill that appeared since is noticed. The routes that show no bills
 * (the older payment list, the direct buttons without the panel, the confirmPayment flow) send no field, and nothing is compared. */
export const NO_CONFIRM_PLAN = "none";
export const confirmPlanValue = (plan: { version: string } | null | undefined) => plan?.version ?? NO_CONFIRM_PLAN;
