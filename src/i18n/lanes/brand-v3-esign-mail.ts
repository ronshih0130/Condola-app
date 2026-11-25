/** Round 24 is OPEN. Null means unapproved, not an invitation to fall back to v2 copy. */
export type ApprovedMailCopy = Readonly<{
  approved: true;
  approval: string;
  version: string;
  subject: string;
  /** Plain text template. HTML is escaped and generated from this same approved source. */
  body: string;
}>;
export type ApprovedSigningCopy = ApprovedMailCopy & Readonly<{ legalNotice: string; cta: string }>;
export type EsignMailCatalog = Readonly<{
  code: ApprovedMailCopy | null;
  signing: ApprovedSigningCopy | null;
}>;
export const esignMailCatalog: EsignMailCatalog = {
  // TODO ROUND_24_Q1: approved code subject/body; placeholders {code}, {minutes}.
  code: null,
  // TODO ROUND_24_Q2: joined + pending signing subject/body; {company}, {property}, {deadline}.
  // TODO ROUND_24_Q3: full legalNotice with approved terms version (no presumed consent).
  // TODO ROUND_24_Q5: cta and entry-link wording; {url} is appended by the renderer.
  signing: null,
};
