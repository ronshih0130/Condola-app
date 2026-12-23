/** What the app asks LINE for when somebody signs in, for each kind of person. The only place: the server builds the
 * address from it and the page compares the address with it.
 * `openid`: which LINE account it is. `profile`: only for LINE's answer whether the person has added the official account. */
export const LINE_PERMISSIONS = {
  tenant: ["openid", "profile"],
  vendor: ["openid", "profile"],
  owner: ["openid", "profile"],
} as const satisfies Record<string, readonly ["openid", ...string[]]>;
export const LINE_SIGN_IN_ONLY = "openid";
/** Without the company's switch, or for a page that doesn't know more yet, only the account itself. */
export const linePermissions = (person: keyof typeof LINE_PERMISSIONS, more: boolean) =>
  more ? LINE_PERMISSIONS[person].join(" ") : LINE_SIGN_IN_ONLY;
/** Sent by an invitation page that also accepts the full list. A page from before the release doesn't send it. */
export const LINE_PERMISSIONS_HEADER = "x-condola-line-permissions";
