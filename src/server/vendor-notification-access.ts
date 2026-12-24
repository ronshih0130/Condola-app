import { cookieName } from "@/lib/cookie-names";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { SESSION_COOKIE } from "./auth";
import { brandV3EnabledForOrg } from "./brand-v3";
import { consentCoversCurrent, readConsent } from "./consent";
import { svc } from "./db";
import { ORG_COOKIE } from "./org-scope";
import { vendorLinkEnabledOn } from "./vendor-repair";
import { centerVendorAccountAdmission, vendorAccountHash } from "./notification-center";
import { isVendorNotificationPath } from "../lib/vendor-workbench-paths";

/**
 * B-064 / VEN-16: the NARROW admission for the signed-in vendor's notification page and its open route (and the
 * root layout's brand on those paths). Unlike vendorWorkbenchAccess (unchanged), it reads no job, history or
 * name before every flag passed. Read order:
 *   1. the account session (app.b026_account_actor) — nothing → off;
 *   2. consent — not current → off;
 *   3. the organization: the organization cookie when it is a UUID, otherwise the account's organization ids only
 *      (app.b064_vendor_account_orgs) — none or several → off;
 *   4. that organization's flags: brand_v3, then app.b064_center_vendor_account_enabled (B-026 account gate,
 *      vendor_workbench, vendor dispatch, notification_center_v2) — any false or a throw → off;
 *   5. only then: the account-in-organization check (cookie case) and the shell's name and company.
 * Every non-`on` result is a 404 to the caller: no body read, no business read, no write, no audit.
 */
export type VendorNotificationScope = { orgId: string; name: string; company: string };
export type VendorNotificationAccess = { state: "on"; scope: VendorNotificationScope; credential: string } | { state: "off" };
export type VendorNotificationDeps = {
  actor: (hash: string) => Promise<string | null>;
  consent: (actor: string) => Promise<boolean>;
  orgs: (hash: string) => Promise<string[]>;
  brandV3: (orgId: string) => Promise<boolean>;
  center: (credential: string, orgId: string) => Promise<boolean>;
  profile: (hash: string, orgId: string) => Promise<{ name: string; company: string } | null>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const denied = (error: unknown) => {
  const code = (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
  return code === "42501" || (error as { message?: string }).message === "errors.forbidden";
};

export const vendorNotificationDeps: VendorNotificationDeps = {
  actor: async hash => {
    try {
      return await svc(null, async client => (await client.query<{ actor: string }>("SELECT app.b026_account_actor($1) AS actor", [hash])).rows[0].actor);
    } catch (error) { if (denied(error)) return null; throw error; }
  },
  consent: async actor => consentCoversCurrent(await readConsent(actor)),
  orgs: hash => svc(null, async client => (await client.query<{ org: string }>(
    "SELECT o::text AS org FROM app.b064_vendor_account_orgs($1) AS o", [hash])).rows.map(row => row.org)),
  brandV3: orgId => brandV3EnabledForOrg(orgId),
  center: async (credential, orgId) => (await centerVendorAccountAdmission(credential, orgId)) === "enabled",
  profile: (hash, orgId) => svc(null, async client => (await client.query<{ name: string; company: string }>(
    "SELECT name,company FROM app.b064_vendor_account_profile($1,$2)", [hash, orgId])).rows[0] ?? null),
};

export async function vendorNotificationAccess(credential: string | undefined, preferredOrg: string | undefined,
  deps: VendorNotificationDeps = vendorNotificationDeps): Promise<VendorNotificationAccess> {
  const off = { state: "off" } as const;
  try {
    if (!credential || credential.length > 512) return off;
    const hash = vendorAccountHash(credential);
    const actor = await deps.actor(hash);
    if (!actor) return off;
    if (!(await deps.consent(actor))) return off;
    const cookieOrg = preferredOrg && UUID.test(preferredOrg) ? preferredOrg.toLowerCase() : null;
    let orgId = cookieOrg;
    if (!orgId) {
      const orgs = await deps.orgs(hash);
      if (orgs.length !== 1) return off;
      orgId = orgs[0];
    }
    if (!(await deps.brandV3(orgId))) return off;
    if (!(await deps.center(credential, orgId))) return off;
    if (cookieOrg && !(await deps.orgs(hash)).includes(cookieOrg)) return off;
    const profile = await deps.profile(hash, orgId);
    if (!profile) return off;
    return { state: "on", scope: { orgId, name: profile.name.trim(), company: profile.company }, credential };
  } catch {
    // A failed lookup is never a silent ON.
    return off;
  }
}

/** One admission per request, shared by the root layout (brand, viewport), the page and its content. */
export const currentVendorNotificationAccess = cache(async (): Promise<VendorNotificationAccess> => {
  const jar = await cookies();
  return vendorNotificationAccess(jar.get(cookieName(SESSION_COOKIE))?.value, jar.get(cookieName(ORG_COOKIE))?.value);
});

/** Root layout brand on /vendor-account/notifications only: the open organization, else null. */
export async function vendorNotificationBrandOrg(): Promise<string | null | undefined> {
  let path = "";
  try { path = (await headers()).get("x-pathname") || ""; } catch { return null; }
  if (!isVendorNotificationPath(path)) return undefined;
  const access = await currentVendorNotificationAccess();
  return access.state === "on" ? access.scope.orgId : null;
}

/** OV-SH-NOTI: whether the workbench shell shows the bell and the 通知 tab (only on pages whose workbench is open). */
export async function vendorBellAdmitted(orgId: string): Promise<boolean> {
  try {
    const credential = (await cookies()).get(cookieName(SESSION_COOKIE))?.value;
    return credential ? (await centerVendorAccountAdmission(credential, orgId)) === "enabled" : false;
  } catch {
    return false;
  }
}

/** Whether job J is still in this account's B-063 job set (confirmed link, active job, vendor_link in effect) in the organization. */
export async function vendorJobLinked(credential: string, orgId: string, jobId: string): Promise<boolean> {
  if (!UUID.test(jobId) || !UUID.test(orgId)) return false;
  const rows = await svc(null, async client => !(await vendorLinkEnabledOn(client, orgId)) ? [] : (await client.query<{ result: { jobId: string }[] }>(
    "SELECT app.b063_vendor_workbench($1,$2) AS result", [vendorAccountHash(credential), orgId])).rows[0]?.result ?? []);
  return rows.some(row => row.jobId === jobId.toLowerCase());
}
