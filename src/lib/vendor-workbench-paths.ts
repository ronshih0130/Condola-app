/** B-063 vendor workbench routes. OFF: /vendor-account is the B-026 account page and the others 404. */
export const VENDOR_WORKBENCH = {
  home: "/vendor-account", jobs: "/vendor-account/jobs", payments: "/vendor-account/payments", account: "/vendor-account/account",
  /** B-064 N-VEN: the signed-in vendor's notification list (its own narrow admission, vendor-notification-access.ts). */
  notifications: "/vendor-account/notifications",
} as const;
/** B-065 我的帳號 sub-pages (開立類型, 印章). */
export const VENDOR_ACCOUNT_PAGES = { issuerType: "/vendor-account/account/issuer-type", stamp: "/vendor-account/account/stamp" } as const;
export const vendorWorkbenchJobHref = (jobId: string) => `${VENDOR_WORKBENCH.jobs}/${encodeURIComponent(jobId)}`;
export const isVendorWorkbenchPath = (path: string) => path === VENDOR_WORKBENCH.home || path.startsWith(`${VENDOR_WORKBENCH.home}/`);
/** Where the workbench routes send someone with no account session, or with terms that are not current. */
export const VENDOR_WORKBENCH_LOGIN = `/login?next=${encodeURIComponent(VENDOR_WORKBENCH.home)}`;
export const VENDOR_WORKBENCH_CONSENT = `/consent?next=${encodeURIComponent(VENDOR_WORKBENCH.home)}`;

/** B-064: the notification page and its open route; their admission never reads workbench history first. */
export const isVendorNotificationPath = (path: string) => path === VENDOR_WORKBENCH.notifications || path.startsWith(`${VENDOR_WORKBENCH.notifications}/`);
