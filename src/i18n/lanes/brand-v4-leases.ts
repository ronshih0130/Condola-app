import type { Locale } from "..";

/** The lease list's own words in Brand 4.0 (hub brand-4.0/wave5/NOTES-leases.md, 「新字」, adopted 2026-12-24). EN is a draft translation. */
const zh = { rest: "其他租約" };
const en: typeof zh = { rest: "Other leases" };
export const brandV4LeasesCopy = (locale: Locale) => locale === "en" ? en : zh;
