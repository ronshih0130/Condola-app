/** MGT-195-AC1: what 「確認已繳款」 sends about the bills it showed. It always sends a value: showing no bill is said as well,
 * so a bill that appeared since is noticed. Only a page from before this field sends nothing. */
export const NO_CONFIRM_PLAN = "none";
export const confirmPlanValue = (plan: { version: string } | null | undefined) => plan?.version ?? NO_CONFIRM_PLAN;
