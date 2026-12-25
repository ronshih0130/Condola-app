import type { Locale } from "../index";

/** Brand 4.0 (Design 2026-12-24): the waiting page names the company. Everything else is the words of today's page. */
const zh = { waiting: "等待{company}的管理員同意" };
const en: typeof zh = { waiting: "Waiting for an administrator of {company} to agree" };
export const brandV4ConsentCopy = (locale: Locale) => locale === "zh-TW" ? zh : en;
