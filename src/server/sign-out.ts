import {
  cookieName, isStaging, SESSION_COOKIE, CHALLENGE_COOKIE, ENV_COOKIE, ORG_COOKIE,
  TENANT_FOCUS_COOKIE, BACKUP_COOKIE, PORTAL_ROLE_COOKIE,
} from "@/lib/cookie-names";
import { appCookieOptions, orgCookieOptions } from "./public-origin";

export const CLEARED_COOKIES: string[] = [
  SESSION_COOKIE, CHALLENGE_COOKIE, ENV_COOKIE, ORG_COOKIE, TENANT_FOCUS_COOKIE, BACKUP_COOKIE, PORTAL_ROLE_COOKIE,
];

/** Host-only cookies from before Domain=.condola.app, plus every domain this app has set. */
const COOKIE_DOMAINS = [undefined, ".condola.app", "condola.app", "app.condola.app", "staging.condola.app"] as const;

export function expiredNamedCookies(names: string[]) {
  const lines: string[] = [];
  const staging = isStaging();
  const domains = staging ? [undefined, "staging.condola.app"] : COOKIE_DOMAINS;
  for (const key of names) {
    if (staging && !CLEARED_COOKIES.includes(key)) continue;
    const name = cookieName(key);
    for (const domain of domains) {
      for (const secure of [false, true]) {
        for (const httpOnly of [false, true]) {
          const parts = [`${name}=`, "Path=/", "Max-Age=0", "Expires=Thu, 01 Jan 1970 00:00:00 GMT", "SameSite=Lax"];
          if (httpOnly) parts.push("HttpOnly");
          if (domain) parts.push(`Domain=${domain}`);
          if (secure) parts.push("Secure");
          lines.push(parts.join("; "));
        }
      }
    }
  }
  return lines;
}

/** Sign-in must drop every environment choice, including a host-only sandbox cookie the jar cannot expire. */
export function expiredEnvChoiceCookies() {
  return expiredNamedCookies([ENV_COOKIE]);
}

export function sessionEntryPath(next: string) {
  const safe = next.startsWith("/") && !next.startsWith("//") ? next : "/auth/continue";
  return `/auth/enter?next=${encodeURIComponent(safe)}`;
}

export function expiredAuthCookies(extraNames: string[] = []) {
  const names = [
    ...CLEARED_COOKIES,
    ...extraNames.filter((name) => name.startsWith("sb-") && !CLEARED_COOKIES.includes(name)),
  ];
  return expiredNamedCookies(names);
}

type CookieSetter = {
  getAll: () => { name: string }[];
  set: (
    name: string,
    value: string,
    options: {
      httpOnly?: boolean;
      path?: string;
      maxAge?: number;
      expires?: Date;
      secure?: boolean;
      sameSite?: "lax";
      domain?: string;
    },
  ) => void;
};

/** Drop the cookies this app sets. The sign-out route also expires every domain variant. */
export function clearAuthCookies(jar: CookieSetter) {
  const extras = isStaging() ? [] : jar.getAll().map((cookie) => cookie.name).filter((name) => name.startsWith("sb-"));
  for (const key of [...CLEARED_COOKIES, ...extras]) {
    const name = cookieName(key);
    try {
      const options = key === ORG_COOKIE ? orgCookieOptions({ maxAge: 0 }) : appCookieOptions({ maxAge: 0 });
      jar.set(name, "", { ...options, expires: new Date(0) });
    } catch (error) {
      console.error("clear cookie", name, error);
    }
  }
}
