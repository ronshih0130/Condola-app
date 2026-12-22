"use client";
import React, { useEffect } from "react";
import type { Locale } from "@/i18n";
import { inviteAcceptCopy } from "@/i18n/lanes/brand-v3-invite-accept";
/** Informational flash only; its company is supplied by the authorized tenant home reader. */
export function LineJoinNotice({ company, locale, cookieName }: { cookieName: string; company: string; locale: Locale }) {
 useEffect(() => { document.cookie = `${cookieName}=; Max-Age=0; Path=/; SameSite=Lax; Secure`; }, [cookieName]);
 return <p className="alert ok" role="status" data-testid="line-join-success">{inviteAcceptCopy(locale).joined.replace("{company}", company)}</p>;
}
